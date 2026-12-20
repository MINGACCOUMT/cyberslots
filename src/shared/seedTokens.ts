/**
 * seedTokens — 文本与上下文种子上行 token 估算单一真源。
 *
 * 从 `engine/historySeed` 拆至 shared，供切引擎预检、原生转录估算、定时任务、赛马与
 * 渲染层共用同一把尺子，避免文本通道按「1 字符 = 1 token」虚高 2.5–3 倍。
 *
 * 校准依据（本机 358 个真实 Pi 会话首轮交接实测）：
 *  - 常规 ASCII 代码/输出：~1/3.2 token/字符（≈0.3125）；
 *  - 非 ASCII（中文等）：~0.9 token/字符（偏保守，防中文正文低估）；
 *  - 高熵连续无空白 ASCII 片段（base64、压缩 JSON、长 SHA/hex 哈希、JWT 等，≥64 字符
 *    且字符跳变与字符类密度高）：~0.5 token/字符，防止 BPE 拆分密度高的载荷被按普通英文低估；
 *  - 仅传字符数（无正文内容）时退回 1:1 保守上界，不猜语种。
 */

export const ASCII_TOKENS_PER_CHAR = 1 / 3.2;
export const HIGH_ENTROPY_ASCII_TOKENS_PER_CHAR = 0.5;
export const NON_ASCII_TOKENS_PER_CHAR = 0.9;
const HIGH_ENTROPY_MIN_RUN = 64;
/** 短十六进制/UUID 串（MD5 32 位、UUID 36 位、git SHA-1 40 位）同样按高熵估算，防日志密集 ID 低估。 */
const HEX_ID_MIN_RUN = 32;

/**
 * 按字符类别与高熵片段估算一段文本的 token 数（返回未取整浮点值，便于多段累加后统一
 * `Math.ceil`，避免逐段向上取整放大误差）。
 */
export function countTextTokens(text: string): number {
  if (!text) return 0;
  let normalAscii = 0;
  let highEntropyAscii = 0;
  let nonAscii = 0;
  let runLen = 0;
  let transitions = 0;
  let prevCode = -1;
  let upperCount = 0;
  let lowerCount = 0;
  let digitCount = 0;
  let symbolCount = 0;
  let hexOnly = true;
  let hexLetterCount = 0;

  const flushRun = (): void => {
    if (runLen === 0) return;
    let highEntropy = false;
    if (runLen >= HIGH_ENTROPY_MIN_RUN && transitions >= runLen * 0.5) {
      const hasMixedCase = upperCount >= runLen * 0.1 && lowerCount >= runLen * 0.1;
      const hasDenseAlnum =
        digitCount >= runLen * 0.15 && upperCount + lowerCount >= runLen * 0.15;
      const hasDenseSymbols =
        symbolCount >= runLen * 0.15 && upperCount + lowerCount + digitCount >= runLen * 0.2;
      highEntropy = hasMixedCase || hasDenseAlnum || hasDenseSymbols;
    }
    if (
      !highEntropy &&
      runLen >= HEX_ID_MIN_RUN &&
      hexOnly &&
      transitions >= runLen * 0.5 &&
      digitCount >= 4 &&
      hexLetterCount >= 4
    ) {
      highEntropy = true;
    }
    if (highEntropy) highEntropyAscii += runLen;
    else normalAscii += runLen;
    runLen = 0;
    transitions = 0;
    prevCode = -1;
    upperCount = 0;
    lowerCount = 0;
    digitCount = 0;
    symbolCount = 0;
    hexOnly = true;
    hexLetterCount = 0;
  };

  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      if (code <= 0x20) {
        flushRun();
        normalAscii++;
      } else {
        if (runLen > 0 && code !== prevCode) transitions++;
        prevCode = code;
        runLen++;
        if (code >= 0x41 && code <= 0x5a) {
          upperCount++;
          if (code <= 0x46) hexLetterCount++;
          else hexOnly = false;
        } else if (code >= 0x61 && code <= 0x7a) {
          lowerCount++;
          if (code <= 0x66) hexLetterCount++;
          else hexOnly = false;
        } else if (code >= 0x30 && code <= 0x39) {
          digitCount++;
        } else {
          symbolCount++;
          if (code !== 0x2d) hexOnly = false; // 仅允许 UUID 连字符 '-'
        }
      }
    } else {
      flushRun();
      nonAscii++;
    }
  }
  flushRun();
  return (
    normalAscii * ASCII_TOKENS_PER_CHAR +
    highEntropyAscii * HIGH_ENTROPY_ASCII_TOKENS_PER_CHAR +
    nonAscii * NON_ASCII_TOKENS_PER_CHAR
  );
}

/**
 * 上下文种子的上行 token 估算：
 *  - 传入文本串：按内容密度校准（ASCII ~1/3.2、高熵无空白 ASCII ~0.5、非 ASCII ~0.9）；
 *  - 仅传入字符数（无文本内容可检视）：退回保守 1:1 上界，不低估纯中文。
 */
export function estimateSeedTokens(seedOrChars: string | number): number {
  if (typeof seedOrChars === 'string') return Math.ceil(countTextTokens(seedOrChars));
  if (!Number.isFinite(seedOrChars) || seedOrChars <= 0) return 0;
  return Math.ceil(seedOrChars);
}
