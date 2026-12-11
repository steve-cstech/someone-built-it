import { describe, expect, it } from 'vitest';
import { parseHtml } from '../src/sources/fetch.js';

const text = (body: string): string => parseHtml(`<html><body>${body}</body></html>`, 'https://a.com/').text;

// Pages often set a price and its period in neighbouring inline tags with no space between them, leaving the gap to
// CSS (a margin). Plain text extraction then glues them: "$0forever", "or$34.99". Both cases are from real pages
// (hivelog.io and hiveloggerapp.com, 11 Dec 2026).
describe('page text: numbers and words in neighbouring inline tags', () => {
  it('separates a number from a word that starts the next tag', () => {
    expect(text('<span class="text-4xl">$0</span><span class="ml-2">forever</span>')).toBe('$0 forever');
  });

  it('separates a word from a currency amount that starts the next tag', () => {
    expect(text('<p>or<span>$34.99 / year</span></p>')).toBe('or $34.99 / year');
    expect(text('<p>from<b>£4.95</b>/mo</p>')).toBe('from £4.95/mo');
  });

  it('separates a word from a number that starts the next tag', () => {
    expect(text('<span>Only</span><span>12</span> left')).toBe('Only 12 left');
  });

  it('keeps a word split across tags whole', () => {
    expect(text('<span>Hive</span><span class="text-primary">Log</span>')).toBe('HiveLog');
    expect(text('<b>bee</b>keeping')).toBe('beekeeping');
  });

  it('keeps a number with a one-letter unit whole, so "12K" stays one ratings count', () => {
    expect(text('<span>12</span><span>K</span> Ratings')).toBe('12K Ratings');
  });

  it('keeps a number whole when it is split across tags', () => {
    expect(text('<span>£4</span><span>.95</span>')).toBe('£4.95');
    expect(text('<span>1</span><span>200</span>')).toBe('1200');
  });

  it('leaves superscripts and subscripts joined (ordinals, chemical formulas)', () => {
    expect(text('<p>the 3<sup>rd</sup> plan</p>')).toBe('the 3rd plan');
    expect(text('<p>H<sub>2</sub>O</p>')).toBe('H2O');
  });

  it('adds nothing where the page already has a space', () => {
    expect(text('<span>$0</span> <span>forever</span>')).toBe('$0 forever');
  });
});
