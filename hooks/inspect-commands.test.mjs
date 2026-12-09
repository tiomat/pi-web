import assert from "node:assert/strict";
import test from "node:test";
import { refusal, renderSession } from "./__fixtures__/agent-session-harness.mjs";

// `/prompt`, `/context` and `/drop` (the pi fork's commands): the page asks the live
// AgentSession, then shows the answer in its command panel instead of sending the text
// to the model. `/drop <index>` writes one context edit; the rest only read.

async function setup(t, { props = {}, commands = {} } = {}) {
  const outputs = [];
  const harness = await renderSession(t, {
    props: { onCommandOutput: (output) => outputs.push(output), ...props },
    server: { commands },
  });
  return { ...harness, outputs };
}

test("/prompt asks for the whole prompt or one section and opens the command panel", async (t) => {
  const { hook, commands, notices, outputs } = await setup(t, {
    commands: {
      get_prompt_output: (command) => ({ title: `System Prompt: ${command.section}`, text: "read, edit" }),
    },
  });

  assert.deepEqual(await hook.result.handleBuiltinSlashCommand("/prompt tools"), { handled: true, action: "showCommandOutput" });
  assert.deepEqual(commands().map((command) => ({ type: command.type, section: command.section })), [
    { type: "get_prompt_output", section: "tools" },
  ]);
  assert.deepEqual(outputs, [{ title: "System Prompt: tools", text: "read, edit" }]);
  assert.deepEqual(notices(), [], "the panel is the answer, not a toast");

  assert.deepEqual(await hook.result.handleBuiltinSlashCommand("/prompt"), { handled: true, action: "showCommandOutput" });
  assert.deepEqual(commands()[1], { sid: "s1", type: "get_prompt_output" });
});

test("/context asks for the breakdown and opens the command panel", async (t) => {
  const { hook, commands, outputs } = await setup(t, {
    commands: { get_context_output: () => ({ title: "Context", text: "Used: 1,200 / 20,000 (6.0%)" }) },
  });
  assert.deepEqual(await hook.result.handleBuiltinSlashCommand("/context"), { handled: true, action: "showCommandOutput" });
  assert.deepEqual(commands().map((command) => command.type), ["get_context_output"]);
  assert.equal(outputs[0].title, "Context");
});

test("/drop without an index lists the candidates", async (t) => {
  const { hook, commands, outputs } = await setup(t, {
    commands: { get_drop_output: () => ({ title: "Drop a message", text: " 1  user  10 tokens  hi" }) },
  });
  assert.deepEqual(await hook.result.handleBuiltinSlashCommand("/drop"), { handled: true, action: "showCommandOutput" });
  assert.deepEqual(commands().map((command) => command.type), ["get_drop_output"]);
  assert.match(outputs[0].text, /1  user/);
});

test("/drop <index> writes the edit, shows the result and refreshes the usage", async (t) => {
  const { hook, commands, outputs, requests } = await setup(t, {
    commands: { drop_message: () => ({ title: "Dropped", text: "2 assistant removed" }) },
  });
  assert.deepEqual(await hook.result.handleBuiltinSlashCommand("/drop 2"), { handled: true, action: "showCommandOutput" });
  assert.deepEqual(commands().map((command) => ({ type: command.type, index: command.index })), [
    { type: "drop_message", index: "2" },
  ]);
  assert.equal(outputs[0].title, "Dropped");
  // The context meter follows the edit (GET /api/agent/[id]).
  assert.ok(requests.some((request) => request.url.startsWith("/api/agent/s1?") && !request.command));
});

test("a refused command is an error notice, not a panel", async (t) => {
  const { hook, notices, outputs, step } = await setup(t, {
    commands: { drop_message: () => refusal("Index must be a number between 1 and 3.") },
  });
  const result = await hook.result.handleBuiltinSlashCommand("/drop 9");
  assert.deepEqual(result, { handled: true, error: "Index must be a number between 1 and 3." });
  assert.deepEqual(outputs, []);
  await step();
  assert.deepEqual(notices(), [{ type: "error", message: "Index must be a number between 1 and 3." }]);
});

test("a chat without a command panel gets the answer as a notice", async (t) => {
  const { hook, notices, step } = await setup(t, {
    props: { onCommandOutput: undefined },
    commands: { get_context_output: () => ({ title: "Context", text: "Used: 1,200" }) },
  });
  assert.deepEqual(await hook.result.handleBuiltinSlashCommand("/context"), { handled: true, message: "Context\n\nUsed: 1,200" });
  await step();
  assert.deepEqual(notices(), [{ type: "success", message: "Context\n\nUsed: 1,200" }]);
});
