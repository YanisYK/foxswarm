// Jury tab capped score display: pre-cap score + short cap reasons, graceful fallback when absent.
// Contract keys: score, score_before_cap, caps_applied, cap_reasons (at most 3 shown in UI).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const appJs = readFileSync(join(pluginRoot, 'ui', 'app.js'), 'utf8');
const stylesCss = readFileSync(join(pluginRoot, 'ui', 'styles.css'), 'utf8');

const pick = (name) => {
  const src = appJs.match(new RegExp(`function\\s+${name}\\s*\\([\\s\\S]*?\\r?\\n  \\}`))?.[0];
  assert.ok(src, `app.js must define ${name}()`);
  return src;
};
const pickConst = (name) => {
  const src = appJs.match(new RegExp(`const\\s+${name}\\s*=\\s*(?:\\{[\\s\\S]*?\\r?\\n  \\};|[^\\n]*;)`))?.[0];
  assert.ok(src, `app.js must define const ${name}`);
  return src;
};

function loadHelpers() {
  const sb = {};
  const parts = [
    pickConst('CAP_LABEL_MAP'),
    pick('esc'),
    pick('stripLongDashes'),
    pick('cleanTextList'),
    pick('formatCapLabel'),
    pick('isVerdictApproved'),
    pick('plainVerdictTagline'),
    pick('plainVerdictSummary'),
    pick('verdictCapInfo'),
    pick('renderVerdictCapLineHtml'),
    pick('pickJuryScoreCap'),
    pick('buildJuryCapHtml'),
    pick('renderVerdictDetailsHtml'),
    pick('renderJuryQualityCardHtml'),
    'Object.assign(this, { verdictCapInfo, renderVerdictCapLineHtml, pickJuryScoreCap, buildJuryCapHtml, renderVerdictDetailsHtml, renderJuryQualityCardHtml });',
  ];
  runInNewContext(parts.join('\n'), sb, { filename: 'ui/app.js#jury-cap-display' });
  return sb;
}

const CAPPED = {
  judge: 'R1 Engineering Judge',
  verdict: 'REVISE',
  score: 75,
  score_before_cap: 97,
  caps_applied: ['anti_pattern_cap_75'],
  cap_reasons: [
    'Host-local config path reported as a public leak',
    'host-local config path reported as a public leak',
    'Unverified screenshot claim',
    'Missing parity proof',
    'Fourth reason must be dropped',
  ],
  blocking_issues: ['Fix the false positive'],
};

describe('Jury tab capped score display', () => {
  const h = loadHelpers();

  it('verdictCapInfo reads score_before_cap and dedupes cap_reasons to at most 3', () => {
    const info = h.verdictCapInfo(CAPPED);
    assert.equal(info.capped, true);
    assert.equal(info.score, 75);
    assert.equal(info.from, 97);
    assert.equal(info.hasReasonText, true);
    assert.deepEqual(Array.from(info.reasons), [
      'Host-local config path reported as a public leak',
      'Unverified screenshot claim',
      'Missing parity proof',
    ]);
  });

  it('falls back gracefully when cap fields are missing, null, or malformed', () => {
    for (const v of [
      { score: 88 },
      { score: 88, score_before_cap: null, caps_applied: [], cap_reasons: [] },
      { score: 88, score_before_cap: 'nope', cap_reasons: 'not-a-list' },
      { score: 88, score_before_cap: 88 },
      { score: 88, score_before_cap: 90 },
      { score: 88, score_before_cap: true },
      null,
    ]) {
      const info = h.verdictCapInfo(v);
      assert.equal(info.from, null, JSON.stringify(v));
      assert.equal(info.capped, false, JSON.stringify(v));
      assert.equal(h.renderVerdictCapLineHtml(info), '', JSON.stringify(v));
    }
    const legacy = h.verdictCapInfo({ score: 80, caps_applied: ['proof_cap_80'] });
    assert.equal(legacy.capped, true);
    assert.equal(legacy.from, null);
    assert.deepEqual(Array.from(legacy.reasons), ['Concrete proof cap (80 max)']);
    assert.equal(legacy.hasReasonText, false);
    const bigDelta = h.verdictCapInfo({ score: 80, score_before_cap: 92 });
    assert.equal(bigDelta.from, 92, 'uncapped >= 4 pt adjustment still surfaces the pre-adjustment score');
  });

  it('judge row line shows "Capped from 97" plus exactly one short escaped reason', () => {
    const html = h.renderVerdictCapLineHtml(h.verdictCapInfo(CAPPED));
    assert.match(html, /class="tl-cap"/);
    assert.match(html, /<span class="tl-cap-from tnum">Capped from 97<\/span>/);
    assert.match(html, /<span class="tl-cap-why">Host-local config path reported as a public leak<\/span>/);
    assert.ok(!html.includes('Unverified screenshot claim'), 'row line shows only the first reason');
    const xss = h.renderVerdictCapLineHtml(h.verdictCapInfo({ score: 70, score_before_cap: 95, cap_reasons: ['<img src=x onerror=alert(1)>'] }));
    assert.ok(!xss.includes('<img'), 'reasons must be HTML escaped');
    const noReason = h.renderVerdictCapLineHtml(h.verdictCapInfo({ score: 75, score_before_cap: 97, caps_applied: [] }));
    assert.match(noReason, /Capped from 97/);
    assert.ok(!noReason.includes('tl-cap-why'));
  });

  it('long reasons are trimmed with an ellipsis and never contain long dashes', () => {
    const long = 'x'.repeat(400);
    const info = h.verdictCapInfo({ score: 70, score_before_cap: 96, cap_reasons: [long, 'Dash \u2014 reason'] });
    assert.ok(info.reasons[0].length <= 140);
    assert.ok(info.reasons[0].endsWith('\u2026'));
    assert.ok(!/[\u2013\u2014]/.test(info.reasons.join(' ')));
  });

  it('drawer Score note lists pre-cap score and up to 3 reasons', () => {
    const html = h.renderVerdictDetailsHtml(CAPPED, 93);
    assert.match(html, /Score note/);
    assert.match(html, /Capped at 75\/100 from 97\/100 by Anti-pattern cap \(75 max\)\. Resolve the blocking issues to lift the cap\./);
    assert.equal((html.match(/<li>/g) || []).length, 3 + 1, '3 cap reasons + 1 blocking issue');
    const plain = h.renderVerdictDetailsHtml({ score: 95, verdict: 'APPROVE' }, 93);
    assert.ok(!plain.includes('Score note'), 'no cap note when fields are absent');
  });

  it('Output quality card shows the capped badge only for the verdict driving the score', () => {
    const verdicts = [CAPPED, { judge: 'R1 Design Judge', score: 90, verdict: 'REVISE' }];
    const info = h.pickJuryScoreCap(verdicts, 75);
    assert.equal(info.from, 97);
    assert.equal(h.pickJuryScoreCap(verdicts, 90), null);
    assert.equal(h.pickJuryScoreCap([{ score: 75 }], 75), null);
    assert.equal(h.pickJuryScoreCap(null, 75), null);
    const capHtml = h.buildJuryCapHtml(info);
    assert.match(capHtml, /class="jq-cap"/);
    assert.match(capHtml, /<span class="jq-cap-badge tnum">Capped from 97<\/span>/);
    assert.match(capHtml, /data-cap-key="97\|75\|/);
    assert.equal(h.buildJuryCapHtml(null), '');
    const model = { pillars: [], evoHtml: '', ariaScore: 'Jury score: 75 out of 100, capped from 97', scoreTone: 'is-bad', score: 75, timingsHtml: '', capHtml };
    const card = h.renderJuryQualityCardHtml(model);
    assert.ok(card.indexOf('jq-body') < card.indexOf('jq-cap'), 'cap line sits under the score row');
    const legacyCard = h.renderJuryQualityCardHtml({ ...model, capHtml: undefined });
    assert.ok(!legacyCard.includes('jq-cap') && !legacyCard.includes('undefined'), 'legacy models without capHtml render cleanly');
  });

  it('wires cap display into judge rows, aria labels, in-place patching, and narrow-safe CSS', () => {
    assert.ok(appJs.includes('${capLineHtml}'), 'judge rows render the cap line');
    assert.ok(appJs.includes('aria-label="${esc(scoreAria)}"'), 'row score announces the pre-cap score');
    assert.ok(appJs.includes(', capped from ${capInfo.from}'), 'card aria label mentions capped from');
    assert.ok(appJs.includes("cardEl.querySelector('.jq-cap')"), 'in-place patch keeps the cap line in sync');
    assert.ok(appJs.includes('rawScore - sc >= 4'), 'legacy Score note gate preserved');
    const cssBlock = (sel) => {
      const at = stylesCss.indexOf(sel);
      assert.ok(at > -1, `styles.css must define ${sel}`);
      return stylesCss.slice(at, stylesCss.indexOf('}', at));
    };
    const jqWhy = cssBlock('.jq-cap-why {');
    assert.ok(jqWhy.includes('text-overflow: ellipsis') && jqWhy.includes('min-width: 0'), '.jq-cap-why must ellipsize inside 300px panels');
    const tlCap = cssBlock('.tl-cap {');
    assert.ok(tlCap.includes('-webkit-line-clamp: 2') && tlCap.includes('overflow: hidden') && tlCap.includes('min-width: 0'), '.tl-cap must clamp to 2 lines inside 300px panels');
    assert.ok(!/[\u2013\u2014]/.test(appJs) && !/[\u2013\u2014]/.test(stylesCss), 'zero long dashes');
  });
});
