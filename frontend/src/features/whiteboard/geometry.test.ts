import { describe, expect, it } from 'vitest';

import { BOARD_HEIGHT, BOARD_WIDTH, MAX_SCALE, MIN_SCALE } from './constants';
import { dropPayload, fitScale, gridLineColor, luminance } from './geometry';

describe('geometry', () => {
  it('fits the logical board into a box by the tighter side, within the scale limits', () => {
    expect(fitScale(BOARD_WIDTH, BOARD_HEIGHT)).toBe(1);
    expect(fitScale(BOARD_WIDTH / 2, BOARD_HEIGHT)).toBe(0.5);
    expect(fitScale(BOARD_WIDTH, BOARD_HEIGHT / 4)).toBe(0.25);
    expect(fitScale(100000, 100000)).toBe(MAX_SCALE);
    expect(fitScale(1, 1)).toBe(MIN_SCALE);
    expect(fitScale(0, 500)).toBe(1);
    expect(fitScale(Number.NaN, 500)).toBe(1);
  });

  it('grid lines are dark on a light board and light on a dark one', () => {
    expect(luminance('#FFFFFF')).toBeCloseTo(1, 2);
    expect(luminance('#000000')).toBe(0);
    expect(luminance('not a colour')).toBe(0.5);
    expect(gridLineColor('#F2EFE9')).toContain('18, 20, 23');
    expect(gridLineColor(null)).toContain('18, 20, 23');
    expect(gridLineColor('#121417')).toContain('242, 239, 233');
  });

  it('a drop is the first file, else the first URL line (comments of a uri-list skipped), else nothing', () => {
    const file = new File(['x'], 'a.png', { type: 'image/png' });
    const data = (files: File[], text: Record<string, string>): Pick<DataTransfer, 'files' | 'getData'> => ({
      files: files as unknown as FileList,
      getData: (type: string) => text[type] ?? '',
    });
    expect(dropPayload(data([file], {}))).toEqual({ kind: 'file', file });
    expect(dropPayload(data([], { 'text/uri-list': '# comment\r\nhttps://example.com/a.png\r\n' }))).toEqual({ kind: 'url', url: 'https://example.com/a.png' });
    expect(dropPayload(data([], { 'text/plain': ' https://example.com/b.png ' }))).toEqual({ kind: 'url', url: 'https://example.com/b.png' });
    expect(dropPayload(data([], {}))).toBeNull();
  });
});
