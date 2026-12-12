import { describe, expect, it } from 'vitest';

import {
  analyzeSelectionWhitespace,
  isSelectionCrossElement,
  processSelectionWhitespace
} from './whitespace-utils';

describe('analyzeSelectionWhitespace', () => {
  it('counts whitespace in ordinary text', () => {
    expect(analyzeSelectionWhitespace('hello world')).toMatchObject({
      hasLeadingWhitespace: false,
      hasTrailingWhitespace: false,
      isWhitespaceHeavy: false,
      newlineCount: 0,
      totalLength: 11,
      whitespaceCount: 1
    });
  });

  it('detects leading and trailing whitespace', () => {
    expect(analyzeSelectionWhitespace(' a ')).toMatchObject({
      hasLeadingWhitespace: true,
      hasTrailingWhitespace: true
    });
  });

  it('does not divide by zero for an empty string', () => {
    expect(analyzeSelectionWhitespace('')).toMatchObject({
      isWhitespaceHeavy: false,
      whitespaceRatio: 0
    });
  });

  it.each([
    { ratio: 'exactly 30%', text: 'ab cd ef g', heavy: false },
    { ratio: '31%', text: 'a'.repeat(69) + ' '.repeat(31), heavy: true }
  ])('treats $ratio whitespace as heavy: $heavy', ({ text, heavy }) => {
    expect(analyzeSelectionWhitespace(text).isWhitespaceHeavy).toBe(heavy);
  });
});

describe('processSelectionWhitespace', () => {
  it('rejects a selection with more than two newlines', () => {
    const result = processSelectionWhitespace(
      document.createRange(),
      'first line\nsecond line\nthird line\nfourth line'
    );

    expect(result.shouldHighlight).toBe(false);
    expect(result.reason).toEqual(expect.any(String));
  });

  it('accepts a selection with exactly two newlines', () => {
    const result = processSelectionWhitespace(
      document.createRange(),
      'line one\nline two\nline three'
    );

    expect(result.shouldHighlight).toBe(true);
  });

  it('rejects a whitespace-heavy selection', () => {
    const result = processSelectionWhitespace(document.createRange(), '  a   b  ');

    expect(result.shouldHighlight).toBe(false);
    expect(result.reason).toEqual(expect.any(String));
  });

  it('passes the range and text through for a normal selection', () => {
    const range = document.createRange();

    const result = processSelectionWhitespace(range, 'a normal selection');

    expect(result.shouldHighlight).toBe(true);
    expect(result.processedText).toBe('a normal selection');
    expect(result.processedRange).toBe(range);
  });

  it('does not trim a selection with a newline and leading whitespace', () => {
    const result = processSelectionWhitespace(document.createRange(), ' leading words\nmore words');

    expect(result.shouldHighlight).toBe(true);
    expect(result.processedText).toBe(' leading words\nmore words');
  });
});

describe('isSelectionCrossElement', () => {
  function makeParagraphs() {
    const container = document.createElement('div');
    container.innerHTML = '<p>First part</p><p>second part</p>';
    const [first, second] = Array.from(
      container.querySelectorAll('p'),
      (paragraph) => paragraph.firstChild!
    );

    return { first: first!, second: second! };
  }

  it('returns false for a range inside one text node', () => {
    const { first } = makeParagraphs();
    const range = document.createRange();
    range.setStart(first, 0);
    range.setEnd(first, 5);

    expect(isSelectionCrossElement(range)).toBe(false);
  });

  it('returns true for a range across two paragraphs', () => {
    const { first, second } = makeParagraphs();
    const range = document.createRange();
    range.setStart(first, 6);
    range.setEnd(second, 6);

    expect(isSelectionCrossElement(range)).toBe(true);
  });
});
