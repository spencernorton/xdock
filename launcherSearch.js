// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

export function normalizeSearchText(value) {
    const text = Array.isArray(value) ? value.filter(Boolean).join(' ') : value ?? '';
    return text.toLocaleLowerCase()
        .normalize('NFKD')
        .replace(/\p{M}/gu, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function words(text) {
    return text.split(/[\s\-_./]+/).filter(Boolean);
}

// Split metadata once, while the catalog is being built. Keep descriptions
// searchable, but don't guess spelling from every word in the description.
export function indexApp({name, displayName, genericName, keywords = [], description, executable}) {
    const title = normalizeSearchText(name);
    const parts = words(title);
    const generic = normalizeSearchText(genericName);
    const aliases = normalizeSearchText([generic, ...keywords, executable, displayName]);
    return {
        title,
        parts,
        initials: parts.map(part => part[0]).join(''),
        generic,
        aliases: words(aliases),
        text: normalizeSearchText([title, aliases, description]),
    };
}

// One insertion, deletion, substitution or adjacent transposition. Only the
// suffix after the first difference can decide the match.
function oneEdit(a, b) {
    if (a.length > b.length)
        return oneEdit(b, a);
    if (b.length - a.length > 1)
        return false;

    let i = 0;
    while (i < a.length && a[i] === b[i])
        i++;
    if (a.length !== b.length)
        return a.slice(i) === b.slice(i + 1);

    return a.slice(i + 1) === b.slice(i + 1) ||
        a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2);
}

function termScore(index, term) {
    if (index.parts.some(word => word.startsWith(term)))
        return 7;
    if (index.aliases.some(word => word.startsWith(term)))
        return 5;
    if (term.length > 1 && index.initials.startsWith(term))
        return 4;
    if (index.text.includes(term))
        return 3;
    if (term.length >= 3 && index.parts.some(word => oneEdit(term, word)))
        return 2;
    if (term.length >= 4 && index.aliases.some(word => oneEdit(term, word)))
        return 1;
    return 0;
}

function score(index, query, terms) {
    if (index.title === query)
        return 10;
    if (index.title.startsWith(query))
        return 9;
    if (index.generic === query)
        return 8;
    // The weakest term wins so a spelling guess never outranks a literal hit.
    let quality = 7;
    for (const term of terms) {
        quality = Math.min(quality, termScore(index, term));
        if (!quality)
            break;
    }
    return quality;
}

export function rankApps(catalog, query, {groups = [], members, compareUsage} = {}) {
    const terms = query.split(' ');
    const native = new Map();
    groups.forEach((group, i) => {
        for (const id of group) {
            if (!native.has(id))
                native.set(id, i);
        }
    });

    // Start from the allowed catalog, never from the unfiltered desktop IDs.
    const matches = [];
    for (const entry of catalog) {
        const group = native.get(entry.id);
        const quality = group === undefined ? score(entry.search, query, terms) : 0;
        if (group !== undefined || quality)
            matches.push({entry, group: group ?? groups.length, quality});
    }
    matches.sort((a, b) => {
        const left = a.entry;
        const right = b.entry;
        return a.group - b.group || b.quality - a.quality ||
            (members && members.has(right.id) - members.has(left.id)) ||
            Number(Boolean(right.favorite)) - Number(Boolean(left.favorite)) ||
            compareUsage?.(left.id, right.id) || left.name.localeCompare(right.name);
    });
    return matches.map(match => match.entry);
}

// Stable sorting keeps the catalog's native ranking within each match tier.
export function rankResults(items, query) {
    const text = normalizeSearchText(query);
    const terms = text.split(' ');
    function relevance(entry) {
        const title = entry.search?.title ?? normalizeSearchText(entry.name);
        if (title === text)
            return 0;
        const parts = entry.search?.parts ?? words(title);
        return terms.every(term => parts.some(part => part.startsWith(term))) ? 1 : 2;
    }

    const kinds = {app: 0, action: 1, settings: 2, calculator: 3};
    return items.map(entry => ({entry, tier: relevance(entry)}))
        .sort((a, b) => a.tier - b.tier ||
            kinds[a.entry.kind ?? 'app'] - kinds[b.entry.kind ?? 'app'])
        .map(match => match.entry);
}
