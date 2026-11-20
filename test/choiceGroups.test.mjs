import assert from "node:assert/strict";
import test from "node:test";
import { createChoiceGroupTools } from "../src/page/choiceGroups.js";

test("a stale later choice group rejects the batch before applying any selections", async (t) => {
  const originalLocation = globalThis.location;
  globalThis.location = new URL("https://example.test/form");
  t.after(() => { globalThis.location = originalLocation; });

  const makeQuestion = (questionKey) => {
    const questionContainer = {};
    return ["A", "B"].map((key) => ({
      questionKey, questionContainer, questionText: questionKey, kind: "radio",
      optionKey: key, name: key, text: key, checked: false, disabled: false
    }));
  };
  const form = [...makeQuestion("first"), ...makeQuestion("second")];
  const grouped = createChoiceGroupTools({
    discover: () => form,
    registerTargets: () => assert.fail("A stale batch must not prepare any writes"),
    setChecked: () => assert.fail("A stale batch must not change any selections")
  });
  assert.equal(grouped.list().questions.length, 2);
  form[3].name = "Changed after reading";
  const result = await grouped.apply({ selections: [
    { questionKey: "first", optionKeys: ["A"] },
    { questionKey: "second", optionKeys: ["B"] }
  ] }, () => true);
  assert.equal(result.status, "invalid_selection");
  assert.equal(result.actionExecuted, false);
});
