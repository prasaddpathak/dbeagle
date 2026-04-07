import { describe, expect, it } from 'vitest';

import { renderStyles } from '../webview/results/styles';

describe('result styles', () => {
  it('constrains the webview root and keeps the grid scroll area as the vertical scroll owner', () => {
    const css = renderStyles();

    expect(css).toContain('html, body, #app');
    expect(css).toContain('overflow: hidden;');
    expect(css).toContain('.shell {');
    expect(css).toContain('.grid-scroll {');
    expect(css).toContain('height: 100%;');
  });

  it('uses layered selection paint instead of replacing the base cell background', () => {
    const css = renderStyles();

    expect(css).toContain('background-image: linear-gradient(var(--selected), var(--selected));');
  });
});
