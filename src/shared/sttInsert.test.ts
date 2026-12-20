import { describe, expect, it } from 'vitest';
import { isSameFrameInterimRedundant, sentenceCompareKey, sentenceDedupeKey, spliceVoiceText } from './sttInsert';

describe('shared/sttInsert', () => {
  it('在中文文本中间插入时不补多余空格，在英文/数字相接处补空格', () => {
    expect(spliceVoiceText('你好世界', { start: 2, end: 2 }, '美丽')).toEqual({
      text: '你好美丽世界',
      cursor: 4,
    });
    expect(spliceVoiceText('helloworld', { start: 5, end: 5 }, 'new')).toEqual({
      text: 'hello new world',
      cursor: 9,
    });
  });

  it('存在选区时替换选中文本并把光标放在新内容末尾', () => {
    expect(spliceVoiceText('请修复这个旧bug', { start: 5, end: 6 }, '新')).toEqual({
      text: '请修复这个新bug',
      cursor: 6,
    });
  });

  it('末尾追加时非空前缀后补空格，去重键剥离首尾标点与空白', () => {
    expect(spliceVoiceText('第一句', null, '第二句')).toEqual({
      text: '第一句 第二句',
      cursor: 7,
    });
    expect(sentenceDedupeKey('  你好，世界。 ')).toBe('你好，世界');
  });

  it('sentenceCompareKey 与 isSameFrameInterimRedundant 处理大小写、句内标点与陈旧前缀', () => {
    expect(sentenceCompareKey('Hello, World!')).toBe('helloworld');
    expect(sentenceCompareKey(' 你好，世界。')).toBe('你好世界');
    expect(isSameFrameInterimRedundant('Hello world.', 'hello world')).toBe(true);
    expect(isSameFrameInterimRedundant('你好，世界。', '你好世界')).toBe(true);
    expect(isSameFrameInterimRedundant('你好世界', '你好')).toBe(true);
    expect(isSameFrameInterimRedundant('你好世界', '   ')).toBe(true);
    expect(isSameFrameInterimRedundant('你好世界', '下一句')).toBe(false);
    expect(isSameFrameInterimRedundant('你好，我是', '你好，我是小明')).toBe(false);
    expect(isSameFrameInterimRedundant('A', 'a b')).toBe(false);
    expect(isSameFrameInterimRedundant('!!! ', '你好')).toBe(false);
    expect(isSameFrameInterimRedundant('foo-bar', 'foo bar')).toBe(true);
    expect(isSameFrameInterimRedundant('「你好」', '你好')).toBe(true);
    expect(spliceVoiceText('甲乙丙丁戊', { start: 5, end: 2 }, '   ')).toEqual({
      text: '甲乙丙丁戊',
      cursor: 2,
    });
  });
});
