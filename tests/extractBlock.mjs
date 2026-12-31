// Extract a named class, function or method block by matching balanced braces
// so unit tests loading production helpers with stand-ins do not break when
// neighbouring code in the same module is removed or moved.

/**
 * Extract the source slice starting at `marker` through its matching closing
 * brace, skipping comments and quoted or template strings.
 *
 * @param {string} source full module source text
 * @param {string | RegExp} marker declaration prefix or anchored pattern
 * @returns {string} extracted declaration block
 */
export function extractBlock(source, marker) {
    let start = -1;
    let searchFrom = 0;

    if (marker instanceof RegExp) {
        const match = source.match(marker);
        if (match && match.index !== undefined) {
            start = match.index;
            searchFrom = start + match[0].length;
        }
    } else {
        start = source.indexOf(marker);
        searchFrom = start + marker.length;
    }

    if (start === -1)
        throw new Error(`Declaration not found: ${marker}`);

    const open = source.indexOf('{', searchFrom);
    if (open === -1)
        throw new Error(`Opening brace not found for: ${marker}`);

    let depth = 0;
    let quote = '';
    let inLineComment = false;
    let inBlockComment = false;

    for (let i = open; i < source.length; i++) {
        const ch = source[i];
        const next = source[i + 1];

        if (inLineComment) {
            if (ch === '\n')
                inLineComment = false;
            continue;
        }
        if (inBlockComment) {
            if (ch === '*' && next === '/') {
                inBlockComment = false;
                i++;
            }
            continue;
        }
        if (quote) {
            if (ch === '\\')
                i++;
            else if (ch === quote)
                quote = '';
            continue;
        }

        if (ch === '/' && next === '/') {
            inLineComment = true;
            i++;
        } else if (ch === '/' && next === '*') {
            inBlockComment = true;
            i++;
        } else if (ch === '\'' || ch === '"' || ch === '`') {
            quote = ch;
        } else if (ch === '{') {
            depth++;
        } else if (ch === '}') {
            depth--;
            if (depth === 0)
                return source.slice(start, i + 1);
        }
    }

    throw new Error(`Unbalanced braces for: ${marker}`);
}
