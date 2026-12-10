import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  buildClearOutput,
  buildContextOutput,
  buildDropListOutput,
  buildDropResultOutput,
  buildPromptOutput,
  contextSizeWarnings,
  listDropCandidates,
  parseDropIndex,
  promptSectionNames,
  selectDropCandidate,
  summarizeContext,
} = await jiti.import("./context-inspect.ts");

const PROMPT = `You are pi.

<preamble-extra>kept in the preamble</preamble-extra>

<tools>
read, edit
</tools>

<environment>
cwd: /project
</environment>`;

const usage = { tokens: 1200, percent: 6, contextWindow: 20_000 };

function user(text) {
  return { role: "user", content: text, timestamp: 1 };
}

function assistant(text) {
  return { role: "assistant", content: [{ type: "text", text }], timestamp: 2, stopReason: "stop" };
}

function system(fields) {
  return { role: "system", content: "", timestamp: 0, ...fields };
}

test("prompt section names are the tag lines, in prompt order", () => {
  assert.deepEqual(promptSectionNames(PROMPT), ["tools", "environment"]);
  assert.deepEqual(promptSectionNames("no sections here"), []);
});

test("/prompt shows the whole prompt with its sections and tools", () => {
  const output = buildPromptOutput(PROMPT, ["read", "edit"]);
  assert.equal(output.title, "System Prompt");
  assert.match(output.text, /^Sections: preamble, tools, environment\nTools: read, edit\n\nYou are pi\./);
  assert.match(output.text, /<environment>\ncwd: \/project\n<\/environment>$/);
});

test("/prompt <section> shows only that section; preamble is what comes before the first tag", () => {
  const tools = buildPromptOutput(PROMPT, ["read"], "tools");
  assert.equal(tools.title, "System Prompt: tools");
  assert.match(tools.text, /^\n?Sections: preamble, tools, environment\nTools: read\n\nread, edit$/);

  const preamble = buildPromptOutput(PROMPT, ["read"], "preamble");
  assert.equal(preamble.title, "System Prompt: preamble");
  assert.ok(preamble.text.endsWith("You are pi.\n\n<preamble-extra>kept in the preamble</preamble-extra>"));

  assert.throws(() => buildPromptOutput(PROMPT, ["read"], "missing"), /Unknown prompt section: missing/);
  assert.throws(() => buildPromptOutput(PROMPT, ["read"], "Bad Name"), /Unknown prompt section: Bad Name/);
});

test("the context breakdown counts prompt sections, tool declarations and messages separately", () => {
  const messages = [
    system({
      content: "base",
      sections: { tools: "x".repeat(400), environment: "y".repeat(40) },
      toolsAdded: [{ name: "read" }],
    }),
    user("hello"),
    assistant("hi there"),
  ];
  const breakdown = summarizeContext({ messages, systemPrompt: PROMPT });

  assert.equal(breakdown.system.total, Math.ceil(PROMPT.length / 4));
  // Largest section first, as pi lists them.
  assert.deepEqual(breakdown.system.sections.map((section) => section.name), ["tools", "environment", "preamble"]);
  assert.deepEqual(breakdown.tools.map((tool) => tool.name), ["read"]);
  // The preamble text before the first section is counted here; the section itself is not duplicated.
  const byName = new Map(breakdown.messages.map((group) => [group.name, group.tokens]));
  assert.ok(byName.get("user") > 0);
  assert.ok(byName.get("assistant") > 0);
  assert.equal(breakdown.conversationTotal, byName.get("user") + byName.get("assistant"));
  assert.equal(breakdown.largest.length, 2);
});

test("a later system message replaces a section by name and removes a tool", () => {
  const messages = [
    system({
      content: "base",
      sections: { tools: "x".repeat(400), environment: "y".repeat(40) },
      toolsAdded: [{ name: "read" }, { name: "sell" }],
    }),
    system({ sections: { environment: null, tools: "z" }, toolsRemoved: [{ name: "sell" }] }),
  ];
  const breakdown = summarizeContext({ messages, systemPrompt: "" });
  assert.deepEqual(breakdown.system.sections.map((section) => section.name), ["preamble", "tools"]);
  assert.deepEqual(breakdown.tools.map((tool) => tool.name), ["read"]);
});

test("/context opens with the window use and lists every source", () => {
  const breakdown = summarizeContext({ messages: [user("hello")], systemPrompt: PROMPT });
  const output = buildContextOutput(usage, breakdown);
  assert.equal(output.title, "Context");
  assert.match(output.text, /^Context\n\nUsed: 1,200 \/ 20,000 \(6\.0%\)\nFree: 18,800\n\nSystem prompt /);
  assert.match(output.text, /\nConversation /);
  assert.match(output.text, /\n  user /);
  assert.doesNotMatch(output.text, /\nSystem prompt[^\n]*\n\s+preamble [^\n]*$/, "sections only, no stray lines");
});

test("/context says the use is unknown until the first response", () => {
  const breakdown = summarizeContext({ messages: [], systemPrompt: "" });
  const output = buildContextOutput({ tokens: null, percent: null, contextWindow: 20_000 }, breakdown);
  assert.match(output.text, /Used: unknown until the next model response/);
});

function projection(entries) {
  return { entries };
}

test("/drop lists the last 20 visible messages with their source entry ids, systems left out", () => {
  const entries = [
    { sourceEntry: { id: "sys" }, messages: [system({ content: "prompt" })] },
    { sourceEntry: { id: "u1" }, messages: [user("one")] },
    { sourceEntry: { id: "a1" }, messages: [assistant("two")] },
  ];
  const candidates = listDropCandidates(projection(entries));
  assert.deepEqual(candidates.map((candidate) => [candidate.index, candidate.entryId, candidate.role]), [
    [1, "u1", "user"],
    [2, "a1", "assistant"],
  ]);

  const many = Array.from({ length: 25 }, (_, i) => ({
    sourceEntry: { id: `e${i}` },
    messages: [user(`message ${i}`)],
  }));
  const window = listDropCandidates(projection(many));
  assert.equal(window.length, 20);
  assert.equal(window[0].entryId, "e5");
  assert.equal(window[0].index, 1);
  assert.equal(window.at(-1).entryId, "e24");
});

test("/drop's index is 1-based inside the listed window", () => {
  assert.equal(parseDropIndex("3", 5), 2);
  assert.equal(parseDropIndex("0", 5), undefined);
  assert.equal(parseDropIndex("6", 5), undefined);
  assert.equal(parseDropIndex("x", 5), undefined);
  assert.equal(parseDropIndex("1.5", 5), undefined);

  const candidates = [
    { entryId: "a", index: 1, role: "user", tokens: 1, preview: "a" },
    { entryId: "b", index: 2, role: "assistant", tokens: 2, preview: "b" },
  ];
  assert.equal(selectDropCandidate(candidates, "2").entryId, "b");
  assert.equal(selectDropCandidate(candidates, "9"), undefined);
});

test("the drop list and a drop result name the message and say the raw entry stays", () => {
  const candidate = { entryId: "e", index: 3, role: "assistant", tokens: 1200, preview: "hi" };
  const list = buildDropListOutput([candidate]);
  assert.equal(list.title, "Drop a message");
  assert.match(list.text, /^Drop a message\n\n 3  assistant  1,200 tokens  hi\n/);
  assert.match(list.text, /The raw entry stays in the session file and exports\.$/);
  assert.equal(buildDropListOutput([]).text, "No model-visible messages to drop.");

  const result = buildDropResultOutput(candidate);
  assert.equal(result.title, "Dropped");
  assert.match(result.text, /^3 assistant 1,200 tokens  hi\n\nRemoved from future model context/);
});

test("warns about an oversized context file and a large skills section", () => {
  const breakdown = summarizeContext({
    messages: [system({ sections: { skills: "x".repeat(20_000) } })],
    systemPrompt: "",
  });

  const warnings = contextSizeWarnings({
    breakdown,
    contextFiles: [
      { path: "/tmp/long/AGENTS.md", content: "x\n".repeat(201) },
      { path: "/tmp/small.md", content: "hello" },
    ],
    contextWindow: 200_000,
  });

  assert.deepEqual(
    warnings.map((warning) => warning.source),
    ["/tmp/long/AGENTS.md", "skills"],
  );
});

test("keeps the skills warning quiet in a large window", () => {
  const breakdown = summarizeContext({
    messages: [system({ sections: { skills: "x".repeat(20_000) } })],
    systemPrompt: "",
  });

  assert.deepEqual(contextSizeWarnings({ breakdown, contextFiles: [], contextWindow: 1_000_000 }), []);
});

test("describes a cleared context", () => {
  assert.deepEqual(buildClearOutput(12), {
    title: "Context cleared",
    text: "12 messages are no longer sent to the model. The session file keeps them and the session tree can return to them.",
  });
});
