import { describe, expect, it } from 'vitest';

import type { Highlight } from '@/types/highlights';

import { createHighlightRenderer } from './highlight-renderer';

function makeContainer(html: string) {
  const container = document.createElement('div');
  container.innerHTML = html;

  return container;
}

function makeHighlight(startOffset: number, endOffset: number, id = 'highlight-1'): Highlight {
  return { id, text: '', startOffset, endOffset, color: 'yellow' };
}

function markTexts(container: HTMLElement, selector = 'mark') {
  return Array.from(container.querySelectorAll(selector), (element) => element.textContent);
}

describe('createHighlightRenderer', () => {
  it('wraps a range inside a single text node', () => {
    const container = makeContainer('<p>Hello brave new world</p>');

    createHighlightRenderer(container).processHighlights([makeHighlight(6, 11)]);

    expect(markTexts(container)).toEqual(['brave']);
    expect(container.textContent).toBe('Hello brave new world');
  });

  it.each([
    { position: 'start', startOffset: 0, endOffset: 5, expected: 'Hello' },
    { position: 'end', startOffset: 16, endOffset: 21, expected: 'world' }
  ])('wraps a range at the very $position of the text', ({ startOffset, endOffset, expected }) => {
    const container = makeContainer('<p>Hello brave new world</p>');

    createHighlightRenderer(container).processHighlights([makeHighlight(startOffset, endOffset)]);

    expect(markTexts(container)).toEqual([expected]);
    expect(container.textContent).toBe('Hello brave new world');
  });

  it('renders two highlights passed in ascending order', () => {
    const container = makeContainer('<p>Hello brave new world</p>');

    createHighlightRenderer(container).processHighlights([
      makeHighlight(0, 5, 'first'),
      makeHighlight(16, 21, 'second')
    ]);

    expect(markTexts(container)).toEqual(['Hello', 'world']);
    expect(container.textContent).toBe('Hello brave new world');
  });

  it('splits a highlight that spans two paragraphs into one mark per text node', () => {
    const container = makeContainer('<p>First part</p><p>second part</p>');

    createHighlightRenderer(container).processHighlights([makeHighlight(6, 16)]);

    expect(markTexts(container)).toEqual(['part', 'second']);
    expect(container.textContent).toBe('First partsecond part');
  });

  it('keeps inline elements when a highlight crosses their boundary', () => {
    const container = makeContainer('<p>one <em>two</em> three</p>');

    createHighlightRenderer(container).processHighlights([makeHighlight(2, 6)]);

    expect(markTexts(container)).toEqual(['e ', 'tw']);
    expect(container.querySelector('em')?.textContent).toBe('two');
    expect(container.textContent).toBe('one two three');
  });

  it.each([
    { reason: 'it starts beyond the text', startOffset: 100, endOffset: 105 },
    { reason: 'it ends beyond the text', startOffset: 6, endOffset: 100 }
  ])('skips a highlight without throwing when $reason', ({ startOffset, endOffset }) => {
    const html = '<p>Hello brave new world</p>';
    const container = makeContainer(html);
    const renderer = createHighlightRenderer(container);

    expect(() => renderer.processHighlights([makeHighlight(startOffset, endOffset)])).not.toThrow();
    expect(markTexts(container)).toEqual([]);
    expect(container.innerHTML).toBe(html);
  });

  it('leaves the DOM unchanged for an empty highlight list', () => {
    const html = '<p>Hello brave new world</p>';
    const container = makeContainer(html);

    createHighlightRenderer(container).processHighlights([]);

    expect(container.innerHTML).toBe(html);
  });

  it('restores the original markup when highlights are cleared', () => {
    const html = '<p>Hello brave new world</p>';
    const container = makeContainer(html);
    const renderer = createHighlightRenderer(container);
    renderer.processHighlights([makeHighlight(6, 11)]);

    renderer.clearHighlights();

    expect(markTexts(container)).toEqual([]);
    expect(container.innerHTML).toBe(html);
  });

  it('reads replaced content after being marked dirty', () => {
    const container = makeContainer('<p>Hello brave new world</p>');
    const renderer = createHighlightRenderer(container);
    renderer.processHighlights([makeHighlight(6, 11)]);

    container.innerHTML = '<p>Entirely fresh content</p>';
    renderer.markDirty();
    renderer.processHighlights([makeHighlight(9, 14)]);

    expect(markTexts(container)).toEqual(['fresh']);
    expect(container.textContent).toBe('Entirely fresh content');
  });

  it('uses the configured wrapper element', () => {
    const container = makeContainer('<p>Hello brave new world</p>');

    createHighlightRenderer(container, { highlightElement: 'span' }).processHighlights([
      makeHighlight(6, 11)
    ]);

    expect(markTexts(container, 'span')).toEqual(['brave']);
    expect(markTexts(container)).toEqual([]);
    expect(container.textContent).toBe('Hello brave new world');
  });
});
