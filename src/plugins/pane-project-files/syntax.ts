type Token = 'accent' | 'ok' | 'warn' | 'muted';
export type CodeFragment = { text: string; token?: Token };
const shared = /(?<comment>\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(?<string>"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`)|(?<number>\b\d+(?:\.\d+)?\b)|(?<keyword>\b(?:async|await|break|case|catch|class|const|continue|default|else|enum|export|extends|false|fn|for|function|if|impl|import|in|interface|let|match|new|null|package|pub|raise|return|self|static|struct|switch|this|throw|true|try|type|undefined|use|var|while|with|yield)\b)/g;
const python = /(?<comment>#[^\n]*)|(?<string>"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')|(?<number>\b\d+(?:\.\d+)?\b)|(?<keyword>\b(?:and|as|assert|async|await|break|class|continue|def|del|elif|else|except|False|finally|for|from|global|if|import|in|is|lambda|None|nonlocal|not|or|pass|raise|return|self|True|try|while|with|yield)\b)/g;
const markup = /(?<comment><!--[\s\S]*?-->)|(?<string>"[^"]*"|'[^']*')|(?<keyword><\/?[A-Za-z][\w:-]*|\/?\s*>|\b[\w:-]+(?=\s*=))/g;
const style = /(?<comment>\/\*[\s\S]*?\*\/)|(?<string>"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')|(?<number>#[\da-f]{3,8}\b|\b\d+(?:\.\d+)?(?:px|rem|em|s|vh|vw|%)?)|(?<keyword>@[\w-]+|[\w-]+(?=\s*:))/gi;
const md = /(?<keyword>^#{1,6}[^\n]*|^>[^\n]*)|(?<string>`+[^`\n]+`+|\*\*[^*\n]+\*\*)/gm;

export function syntaxParts(source: string, filename: string): CodeFragment[] {
  const ext = filename.toLowerCase().split('.').pop();
  const grammar = ext === 'py' ? python : /^(html?|xml|svg|svelte|vue)$/.test(ext || '') ? markup
    : /^(css|scss|less)$/.test(ext || '') ? style : /^(md|mdx|markdown)$/.test(ext || '') ? md
      : /^(ts|tsx|js|jsx|mjs|cjs|json|jsonc|go|rs|php|java|kt|cs|swift|rb|sql|c|cpp|h|sh|ps1|toml|ya?ml)$/
        .test(ext || '') ? shared : null;
  if (!grammar) return [{ text: source }];

  const parts: CodeFragment[] = [];
  let end = 0;
  for (const match of source.slice(0, 32 * 1024).matchAll(grammar)) {
    if (parts.length >= 6000) break; // Keep the editable overlay responsive on large source files.
    const offset = match.index;
    if (offset > end) parts.push({ text: source.slice(end, offset) });
    const result = match.groups || {};
    const token: Token = result.comment ? 'muted' : result.string ? 'ok' : result.number ? 'warn' : 'accent';
    parts.push({ text: match[0], token });
    end = offset + match[0].length;
  }
  if (end < source.length) parts.push({ text: source.slice(end) });
  return parts;
}
