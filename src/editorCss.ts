import postcss, { type Root } from "postcss";

/** Recover complete CSS statements, not guesses at a partially typed theme value. */
export function recoverEditorCss(css: string, file: string): { root: Root; complete: boolean } {
  const root = postcss.root();
  let complete = true;
  const append = (text: string) => {
    try {
      root.append(postcss.parse(text, { from: file, map: false }).nodes);
      return true;
    } catch {
      return false;
    }
  };

  // Skip strings, comments, escapes and *balanced* groups. An unfinished
  // function or arbitrary value must not hide the enclosing block's `}`.
  const tokens = [
    ...css.matchAll(
      /\/\*[\s\S]*?(?:\*\/|$)|"(?:[^"\\\r\n\f]|\\(?:\r\n|[\s\S]))*"?|'(?:[^'\\\r\n\f]|\\(?:\r\n|[\s\S]))*'?|\\[\s\S]|[()[\]{};]/g,
    ),
  ];
  const groups: number[] = [];
  const closes = new Map<number, number>();
  for (const [i, [token]] of tokens.entries()) {
    if (token === "(" || token === "[") groups.push(i);
    else if (token === ")" || token === "]") {
      const open = groups.at(-1);
      if (open !== undefined && tokens[open]![0] === (token === ")" ? "(" : "[")) {
        closes.set(open, i);
        groups.pop();
      }
    }
  }

  let start = 0;
  let headerEnd = 0;
  let depth = 0;
  let boundary = 0;
  const pandaHeader = () => {
    const header = css.slice(start, headerEnd);
    return /^(?:\s|\/\*[\s\S]*?\*\/)*@panda(?=[\s/{])/.test(header) ? header : undefined;
  };
  for (let i = 0; i < tokens.length; i++) {
    const close = closes.get(i);
    if (close !== undefined) {
      i = close;
      continue;
    }
    const { 0: token, index } = tokens[i]!;
    const end = index! + 1;
    if (token === "{") {
      if (depth++ === 0) headerEnd = end;
    } else if (token === "}") {
      if (depth === 0) {
        append(css.slice(start, index));
        complete = false;
        start = end;
      } else if (--depth === 0) {
        if (!append(css.slice(start, end))) {
          // A Panda body never contributes to the Tailwind model. Keep its
          // name even if a declaration inside is not valid CSS yet.
          const header = pandaHeader();
          if (!header || !append(`${header}}`)) complete = false;
        }
        start = end;
      }
    } else if (token === ";" && depth === 0) {
      if (!append(css.slice(start, end))) complete = false;
      start = end;
    }
    if (token === "{" || token === "}" || token === ";") boundary = end;
  }

  if (depth) {
    complete = false;
    const header = pandaHeader();
    append(header ? `${header}}` : css.slice(start, boundary) + "}".repeat(depth));
  } else if (!append(css.slice(start))) {
    complete = false;
  }
  return { root, complete };
}
