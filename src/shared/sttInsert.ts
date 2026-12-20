/**
 * sttInsert.ts — 双端共用语音识别（STT）文本在光标/选区处的智能拼接算法。
 *
 * 核心设计：
 * 1. 优先在用户当前光标位置插入（而非强制追加到末尾）；
 * 2. 若存在选中区域（start !== end），则替换选中内容；
 * 3. 智能处理分词空格：
 *    - 若在末尾追加，保持在非空前缀后补空格，保证追加分句的自然停顿；
 *    - 若在文本中间插入：
 *      - 纯中文（汉字/全角标点）相接时不插入冗余空格；
 *      - 仅在英文字母/数字相接时补充空格（padLeft / padRight）；
 *      - 若相接侧已有空白符（空格/换行），绝不重复添加多余空格；
 * 4. 返回插入后的全新文本与新光标索引位置（紧跟在插入内容之后）。
 */

export interface TextSelection {
  start: number;
  end: number;
}

export interface SpliceVoiceResult {
  text: string;
  cursor: number;
}

/** 判断字符是否为拉丁字母或数字（需要英文分词空格）。 */
function isAlphaNum(ch?: string): boolean {
  if (!ch) return false;
  return /[a-zA-Z0-9]/.test(ch);
}

/** 分句去重比对键：去首尾空白与两端句读标点，用于「interim 提升结算 vs 服务端迟到 final」判重。 */
export function sentenceDedupeKey(text: string): string {
  return text
    .trim()
    .replace(/^[。，！？；：、,.!?;:'"“”‘’…—~·\s]+/u, '')
    .replace(/[。，！？；：、,.!?;:'"“”‘’…—~·\s]+$/u, '');
}

/** 归一化比较键：小写并剥离全部空白与标点，用于容忍大小写与句内标点差异的判重。 */
export function sentenceCompareKey(text: string): string {
  return sentenceDedupeKey(text)
    .toLowerCase()
    .replace(/[。，！？；：、,.!?;:'"“”‘’…—~·()（）[\]【】《》「」『』\-–/\s]+/gu, '');
}

/** 同帧同时携带 final 与 interim 时判断 interim 是否为冗余/陈旧前缀预览。 */
export function isSameFrameInterimRedundant(finalText: string, interimText: string): boolean {
  const trimmedInterim = interimText.trim();
  if (!trimmedInterim) return true;
  const finalKey = sentenceCompareKey(finalText);
  const interimKey = sentenceCompareKey(trimmedInterim);
  if (!interimKey) return true;
  return finalKey === interimKey || finalKey.startsWith(interimKey);
}

/**
 * 将语音识别结果插入到 base 文本的光标或选区处。
 */
export function spliceVoiceText(
  base: string,
  selection: TextSelection | null | undefined,
  voiceText: string,
): SpliceVoiceResult {
  const trimmedVoice = voiceText.trim();
  if (!trimmedVoice) {
    const fallbackCursor = selection
      ? Math.max(0, Math.min(Math.min(selection.start, selection.end), base.length))
      : base.length;
    return { text: base, cursor: fallbackCursor };
  }

  const rawStart = selection?.start ?? base.length;
  const rawEnd = selection?.end ?? base.length;
  const validStart = Math.max(0, Math.min(Math.min(rawStart, rawEnd), base.length));
  const validEnd = Math.max(validStart, Math.min(Math.max(rawStart, rawEnd), base.length));

  const before = base.slice(0, validStart);
  const after = base.slice(validEnd);

  let padLeft = '';
  if (before.length > 0 && !/\s$/.test(before)) {
    if (validStart >= base.length) {
      padLeft = ' ';
    } else if (isAlphaNum(before.slice(-1)) && isAlphaNum(trimmedVoice[0])) {
      padLeft = ' ';
    }
  }

  let padRight = '';
  if (after.length > 0 && !/^\s/.test(after)) {
    if (isAlphaNum(trimmedVoice.slice(-1)) && isAlphaNum(after[0])) {
      padRight = ' ';
    }
  }

  const inserted = padLeft + trimmedVoice + padRight;
  const nextText = before + inserted + after;
  const nextCursor = before.length + (padLeft + trimmedVoice).length;

  return {
    text: nextText,
    cursor: nextCursor,
  };
}
