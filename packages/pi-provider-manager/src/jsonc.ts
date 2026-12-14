export function stripJsonComments(content: string): string {
  let result = "";
  let inString = false;
  let escaped = false;

  for (let index = 0; index < content.length; index += 1) {
    const current = content[index];
    const next = content[index + 1];

    if (inString) {
      result += current;
      if (escaped) {
        escaped = false;
      } else if (current === "\\") {
        escaped = true;
      } else if (current === '"') {
        inString = false;
      }
      continue;
    }

    if (current === '"') {
      inString = true;
      result += current;
      continue;
    }

    if (current === "/" && next === "/") {
      index += 1;
      while (index + 1 < content.length && content[index + 1] !== "\n") index += 1;
      continue;
    }

    if (current === "/" && next === "*") {
      index += 1;
      while (index + 1 < content.length && !(content[index] === "*" && content[index + 1] === "/")) {
        if (content[index] === "\n") result += "\n";
        index += 1;
      }
      index += 1;
      continue;
    }

    result += current;
  }

  return result;
}
