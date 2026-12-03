import { esc } from './utils.js';

function formatInlineMd(escapedLine) {
  const codeSpans = [];
  const linkSpans = [];
  let text = String(escapedLine || '').replace(/`([^`\n]+)`/g, (_m, inner) => {
    const token = `\x00QCODE${codeSpans.length}\x00`;
    codeSpans.push(`<code>${inner}</code>`);
    return token;
  });
  text = text.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)<]+)\)/g, (_m, label, url) => {
    const token = `\x00QLINK${linkSpans.length}\x00`;
    linkSpans.push(`<a href="${url}" target="_blank" rel="noopener" class="q-ext-link">${label}</a>`);
    return token;
  });
  text = text
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(https?:\/\/(?:(?!&(?:quot|gt|lt|#39);)[^\s<)])+)/g, '<a href="$1" target="_blank" rel="noopener" class="q-ext-link">$1</a>');
  text = text.replace(/\x00QLINK(\d+)\x00/g, (_m, idx) => linkSpans[Number(idx)] || '');
  text = text.replace(/\x00QCODE(\d+)\x00/g, (_m, idx) => codeSpans[Number(idx)] || '');
  return text;
}

export function formatMarkdown(raw) {
  const source = String(raw || '').replace(/\r\n?/g, '\n').trim();
  if (!source) return '';

  const blocks = [];
  const codeRegex = /```([a-z0-9_-]*)\n([\s\S]*?)```/gi;
  let lastIdx = 0;
  let match;

  while ((match = codeRegex.exec(source)) !== null) {
    if (match.index > lastIdx) {
      blocks.push({ type: 'text', value: source.slice(lastIdx, match.index) });
    }
    blocks.push({ type: 'code', lang: match[1] || '', value: match[2] });
    lastIdx = codeRegex.lastIndex;
  }
  if (lastIdx < source.length) {
    blocks.push({ type: 'text', value: source.slice(lastIdx) });
  }

  return blocks
    .map((blk) => {
      if (blk.type === 'code') {
        return `<pre class="q-code-block"><code>${esc(blk.value.replace(/\n$/, ''))}</code></pre>`;
      }
      const lines = blk.value.split('\n');
      const out = [];
      let inList = false;

      const closeList = () => {
        if (inList) {
          out.push('</ul>');
          inList = false;
        }
      };

      for (const rawLine of lines) {
        const line = rawLine.trimEnd();
        const trimmed = line.trim();
        if (!trimmed) {
          closeList();
          continue;
        }
        const hMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
        if (hMatch) {
          closeList();
          out.push(`<div class="q-md-h">${formatInlineMd(esc(hMatch[2]))}</div>`);
          continue;
        }
        const liMatch = trimmed.match(/^(?:[-*•]|\d+\.)\s+(.+)$/);
        if (liMatch) {
          if (!inList) {
            out.push('<ul class="q-md-ul">');
            inList = true;
          }
          out.push(`<li>${formatInlineMd(esc(liMatch[1]))}</li>`);
          continue;
        }
        closeList();
        out.push(`<p class="q-md-p">${formatInlineMd(esc(line))}</p>`);
      }
      closeList();
      return out.join('');
    })
    .join('');
}
