// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { sanitizeHtml } from '../src/lib/sanitize-html';

it('cleans elements nested inside an unwrapped, non-allow-listed wrapper', () => {
  const out = sanitizeHtml('<center><img src=x onerror="window.__xss=1"><a href="javascript:alert(1)" onclick="x()">x</a><iframe src="//evil"></iframe></center>');
  expect(out).not.toMatch(/onerror|onclick|javascript:|iframe|center/i);
  expect(out).toContain('<img src="x">');
});

it('cleans through several unknown wrappers and drops foreign content', () => {
  const out = sanitizeHtml('<article><section><b onmouseover="x()">hi</b></section></article><math><mtext><img src=x onerror=1></mtext></math><svg><script>1</script></svg>');
  expect(out).toBe('<b>hi</b>');
});

it('rejects obfuscated script urls but keeps ordinary and relative links', () => {
  const out = sanitizeHtml('<a href="java\tscript:alert(1)">a</a><a href=" JAVASCRIPT:alert(1)">b</a><a href="data:text/html,x">c</a><a href="/files?path=%2Fa">d</a><a href="https://example.com">e</a><img src="data:image/png;base64,AAAA"><img src="data:image/svg+xml,<svg/>">');
  expect(out).toBe('<a>a</a><a>b</a><a>c</a><a href="/files?path=%2Fa">d</a><a href="https://example.com">e</a><img src="data:image/png;base64,AAAA"><img>');
});

it('keeps formatting styles and removes layout-hijacking ones', () => {
  const out = sanitizeHtml('<div style="position:fixed;inset:0;z-index:99999;background-color:red;color:blue;margin-left:-999px;text-align:center">x</div><span style="background:url(javascript:1)">y</span>');
  expect(out).toBe('<div style="background-color: red; color: blue; text-align: center">x</div><span>y</span>');
});

it('preserves the editor\'s own structures', () => {
  const html = '<h1>T</h1><ul class="cbx-checklist"><li data-checked="true">a</li></ul><table><tbody><tr><td colspan="2">c</td></tr></tbody></table><font color="#ff0000">r</font>';
  expect(sanitizeHtml(html)).toBe(html);
});
