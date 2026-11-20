// Isolated, credential-free real Chromium extension QA. Never uses a personal profile.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
const here = path.dirname(fileURLToPath(import.meta.url));
const extension = path.resolve(here, '../..');
const out = process.env.QA_OUTPUT || path.join(extension, 'qa-output');
await mkdir(out, { recursive: true });
const fixture = await readFile(path.join(here, 'fixture.html'));
const choiceForm = await readFile(path.join(here, 'choice-form.html'));
let scenario = null;
const requests = [];
const response = (res, value) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
const tool = (name, args, id) => ({ choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] });
const unwrap = (text) => { const envelope = JSON.parse(text); return envelope.kind === 'external_data' ? JSON.parse(envelope.data) : envelope; };

const expectedAnswers = [
  ['A'], ['B'], ['C'], ['B'], ['A'], ['C'], ['A'], ['B'], ['A', 'C'], ['B', 'C'],
  ['A'], ['B'], ['A'], ['B'], ['A'], ['B'], ['A'], ['B'], ['A'], ['B']
];
const labelsFor = number => number > 10 ? { A: '正确', B: '错误' } : { A: '甲', B: '乙', C: '丙' };
const questionNumber = question => Number(question.stem.match(/^(\d+)、/)?.[1]);

function visibleTarget(result, name) {
  const targets = result.targets.filter(target => target.name === name && target.inViewport && !target.disabled);
  assert.equal(targets.length, 1, `Expected one visible enabled target named ${name}`);
  return targets[0].targetId || targets[0].id;
}

function runChoiceFormStep(res, body, latest) {
  const step = scenario.step++;
  const call = (name, args) => response(res, tool(name, args, `form-${step}`));
  if (step === -1) {
    const names = body.tools.map(entry => entry.function.name);
    assert.ok(names.includes('list_choice_groups'));
    assert.ok(names.includes('apply_choice_groups'));
    return call('scroll', { direction: 'down', amount: 400 });
  }
  if (step === 0) {
    assert.equal(latest.verified, true, JSON.stringify(latest));
    assert.equal(latest.scope, 'container');
    assert.ok(latest.after.y > latest.before.y);
    return call('list_choice_groups', { page: 1, pageSize: 8 });
  }

  if ([1, 3, 5].includes(step)) {
    const page = (step + 1) / 2;
    const firstQuestion = (page - 1) * 8 + 1;
    const lastQuestion = Math.min(20, page * 8);
    assert.equal(latest.ok, true);
    assert.equal(latest.questionCount, 20);
    assert.equal(latest.page, page);
    assert.equal(latest.pageCount, 3);
    assert.equal(latest.hasMore, page < 3);
    assert.equal(latest.answeredQuestionCount, [1, 9, 16][page - 1]);
    assert.deepEqual(latest.questions.map(questionNumber), Array.from({ length: lastQuestion - firstQuestion + 1 }, (_, i) => firstQuestion + i));
    const selections = latest.questions.map(question => {
      const number = questionNumber(question);
      assert.ok(question.questionKey);
      assert.ok(!scenario.seenGroups.has(question.questionKey), `Duplicate key for question ${number}`);
      scenario.seenGroups.add(question.questionKey);
      assert.equal(question.questionType, number === 9 || number === 10 ? 'multiple' : 'single');
      const labels = labelsFor(number);
      const optionKeys = expectedAnswers[number - 1].map(answer => {
        const matching = question.options.filter(option => option.text.endsWith(labels[answer]) && !option.disabled);
        assert.equal(matching.length, 1, `Question ${number} is missing option ${labels[answer]}`);
        return matching[0].key;
      });
      return { questionKey: question.questionKey, optionKeys };
    });
    scenario.selections = selections;
    return call('apply_choice_groups', { selections });
  }

  if ([2, 4, 6, 7].includes(step)) {
    assert.equal(latest.ok, true, JSON.stringify(latest));
    assert.equal(latest.verified, true);
    assert.equal(latest.questionCount, 20);
    assert.equal(latest.answeredQuestionCount, { 2: 9, 4: 16, 6: 20, 7: 20 }[step]);
    assert.equal(latest.actionExecuted, step !== 7);
    assert.equal(latest.groups.length, scenario.selections.length);
    for (const selection of scenario.selections) {
      const group = latest.groups.find(entry => entry.questionKey === selection.questionKey);
      assert.ok(group?.verified);
      assert.deepEqual([...group.selectedOptions].sort(), [...selection.optionKeys].sort());
    }
    if (step === 2 || step === 4) return call('list_choice_groups', { page: step / 2 + 1, pageSize: 8 });
    if (step === 6) return call('apply_choice_groups', { selections: scenario.selections });
    return call('list_choice_groups', { page: 1, pageSize: 8 });
  }

  if (step === 8) {
    assert.equal(latest.questionCount, 20);
    assert.equal(latest.answeredQuestionCount, 20);
    return call('get_page_state', { maxElements: 35, region: 'viewport' });
  }
  if (step === 9) {
    assert.match(latest.text, /已答 20\/20 题/);
    return call('click', { targetId: visibleTarget(latest, '提交试卷') });
  }
  if (step === 10) {
    assert.equal(latest.verified, true);
    return call('list_targets', { pageSize: 15, region: 'dialog' });
  }
  if (step === 11) {
    assert.equal(latest.region, 'dialog');
    assert.ok(!latest.targets.some(target => target.name === '提交试卷'));
    return call('click', { targetId: visibleTarget(latest, '确定') });
  }
  if (step === 12) {
    assert.equal(latest.verified, true);
    scenario.result = latest;
    return call('get_page_state', { maxElements: 35, region: 'viewport' });
  }

  assert.equal(step, 13);
  assert.match(latest.url, /#submitted$/);
  assert.match(latest.text, /交卷成功/);
  return response(res, { choices: [{ message: { role: 'assistant', content: 'QA completed' } }] });
}

const server = createServer(async (req, res) => {
  try {
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(req.url === '/choice-form' ? choiceForm : fixture);
      return;
    }
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    if (!body.tools) {
      if (body.stream) { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: 'QA turn ended; inspect actual DOM and verification evidence.' } }] })}\n\ndata: [DONE]\n\n`); }
      else response(res, { choices: [{ message: { content: '{"sticker":null}' } }] });
      return;
    }
    requests.push(body);
    if (scenario.greeting) {
      scenario.result = { verified: null };
      return response(res, { choices: [{ message: { role: 'assistant', content: 'Hello' } }] });
    }
    const results = body.messages.filter(m => m.role === 'tool').map(m => unwrap(m.content));
    if (scenario.choiceForm) return runChoiceFormStep(res, body, results.at(-1));
    // Only inspect tool results from the current turn, one new page per scenario.
    if (!results.length) return response(res, tool('get_page_state', { maxElements: 60, region: 'all' }, 'observe'));
    if (results.length === 1) {
      const target = results[0].targets.find(t => t.name === scenario.target);
      assert.ok(target, `Missing target ${scenario.target}: ${JSON.stringify(results[0].targets)}`);
      await scenario.beforeAction?.(scenario.page);
      return response(res, tool(scenario.action, { targetId: target.targetId || target.id, ...scenario.args }, 'act'));
    }
    scenario.result = results.at(-1);
    return response(res, { choices: [{ message: { role: 'assistant', content: 'QA completed' } }] });
  } catch (error) { scenario && (scenario.error = String(error.stack)); res.writeHead(500); res.end(String(error)); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const profile = await mkdtemp(path.join(tmpdir(), 'nahida-browser-qa-'));
let context;
const report = { origin, realBrowser: true, model: 'deterministic local mock; not a real-model quality test', results: [] };
try {
  context = await chromium.launchPersistentContext(profile, {
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : { channel: 'chromium' }),
    headless: process.env.QA_HEADED !== '1',
    ignoreDefaultArgs: ['--disable-extensions'],
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`]
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', { timeout: 15000 });
  await worker.evaluate(async origin => chrome.storage.local.set({
    nahida_llm_config: { apiBaseUrl: `${origin}/v1`, model: 'local-fixture', apiKey: 'local-fixture-not-a-secret' },
    nahida_page_action_enabled: true, nahida_pure_mode: false
  }), origin);
  const cases = [
    { target: 'Covered button', action: 'click', args: {}, verified: false, setup: p => p.evaluate(() => window.showFixtureOverlay()), check: async p => { assert.equal(await p.evaluate(() => window.coveredClicks), 0); assert.equal(scenario.result.actionExecuted, false); } },
    { target: 'Modal background button', action: 'click', args: {}, verified: false, beforeAction: p => p.evaluate(() => document.querySelector('#page-modal').hidden = false), check: async p => { assert.equal(await p.evaluate(() => window.coveredClicks), 0); assert.equal(scenario.result.status, 'blocked_occluded'); } },
    { target: 'Modal inside button', action: 'click', args: {}, verified: true, setup: p => p.evaluate(() => document.querySelector('#page-modal').hidden = false), check: async p => assert.equal(await p.locator('#modal-inside').getAttribute('aria-expanded'), 'true') },
    { target: 'Shadow button', action: 'click', args: {}, verified: true, check: async p => assert.equal(await p.locator('#shadow-fixture button').getAttribute('aria-expanded'), 'true') },
    { target: 'No-tool greeting', greeting: true, verified: null, check: async () => {} },
    { target: 'Expand details', action: 'click', args: {}, verified: true, check: async p => { assert.equal(await p.locator('#expand').getAttribute('aria-expanded'), 'true'); assert.equal(await p.evaluate(() => window.fixtureClicks), 1); } },
    { target: 'Display name', action: 'type', args: { text: 'Alice', clear: true }, verified: true, check: async p => assert.equal(await p.locator('#name').inputValue(), 'Alice') },
    { target: 'Color', action: 'select_option', args: { value: 'blue' }, verified: true, check: async p => assert.equal(await p.locator('#color').inputValue(), 'blue') },
    { target: 'Subscribe locally', action: 'set_checked', args: { checked: true }, verified: true, check: async p => assert.equal(await p.locator('#subscribe').isChecked(), true) },
    { target: 'No-op button', action: 'click', args: {}, verified: false, check: async p => assert.equal(await p.evaluate(() => window.fixtureClicks), 0) },
    { target: 'Accepted replacement', action: 'type', args: { text: 'Alice', clear: true }, verified: true, check: async p => assert.equal(await p.locator('#accepted').inputValue(), 'Alice') },
    { target: 'Rejected replacement', action: 'type', args: { text: 'Alice', clear: true }, verified: false, check: async p => assert.equal(await p.locator('#rejected').inputValue(), 'REJECTED') },
    { target: 'Long choice form', choiceForm: true, verified: true, check: async page => {
      assert.equal(scenario.step, 14);
      assert.equal(scenario.seenGroups.size, 20);
      assert.deepEqual(await page.evaluate(() => window.submittedAnswers), expectedAnswers);
      assert.ok(await page.getByRole('heading', { name: '交卷成功' }).isVisible());
    } }
  ];
  for (const testCase of cases) {
    const page = await context.newPage();
    scenario = { ...testCase, page, step: -1, seenGroups: new Set() };
    try {
      await page.goto(testCase.choiceForm ? `${origin}/choice-form` : origin);
      await testCase.setup?.(page);
      await page.getByRole('button', { name: '页面悬浮图标', exact: true }).click();
      const input = page.locator('#ys-floating-icon-extension-root').locator('textarea.input');
      await input.fill(testCase.greeting ? '你好' : testCase.choiceForm ? '请完成本地表单的20道题并提交，最后核对结果。' : `Local QA: ${testCase.action} ${testCase.target} ${JSON.stringify(testCase.args)}`);
      await input.press('Enter');
      // The key check is asynchronous and the composer is still enabled before
      // the turn starts. The user bubble persists even if a mock reply is instant.
      await page.waitForFunction(() => {
        const root = document.querySelector('#ys-floating-icon-extension-root').shadowRoot;
        return root.querySelector('.msg.user') && !root.querySelector('textarea.input').disabled;
      }, undefined, { timeout: testCase.choiceForm ? 45000 : 20000 });
      assert.ok(!scenario.error, scenario.error);
      assert.ok(scenario.result, scenario.error || 'No tool result reached local mock');
      await testCase.check(page);
      assert.equal(scenario.result.verified, testCase.verified, JSON.stringify(scenario.result));
      const progress = await page.locator('.execution-progress-text').allTextContents();
      if (testCase.greeting) assert.deepEqual(progress, []);
      else {
        assert.equal(progress.length, 1, JSON.stringify(progress));
        assert.match(progress[0], /本轮已结束/);
        assert.doesNotMatch(progress[0], /预计剩余|[0-9]+\s*\/\s*[0-9]+/);
        if (!testCase.verified) assert.match(progress[0], /已核验操作 0 次/);
      }
      report.results.push({ target: testCase.target, passed: true, toolResult: scenario.result, progress });
    } catch (error) {
      report.results.push({ target: testCase.target, passed: false, error: String(error.stack), toolResult: scenario.result });
    }
    await page.screenshot({ path: path.join(out, `${testCase.target.replaceAll(' ', '-')}.png`) });
    await page.close();
  }
} finally {
  report.requests = requests.length;
  await writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
  await context?.close();
  await new Promise(resolve => server.close(resolve));
  await rm(profile, { recursive: true, force: true });
}
console.log(JSON.stringify(report, null, 2));
if (report.results.some(r => !r.passed)) process.exitCode = 1;
