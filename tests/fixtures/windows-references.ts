export const externalChapter = 'file:///tmp/chapters_main.tex#L7';
export const windowsReferences: { text: string; file: string; location?: string }[] = [
  ...['\\#L7', '\\:7', '&#35;L7', '&#58;7', '&#x23;L7', '&#x3a;7', '&num;L7', '&colon;7']
    .map(location => ({ text: 'chapters\\_main.tex' + location, file: 'chapters/_main.tex' })),
  ...['file://./', 'file://../'].map(prefix => ({ text: prefix + 'chapters\\_main.tex:7', file: 'chapters/_main.tex' })),
  ...['> [x](\n>   <D&#38;E\\_main.tex:7>)', '> > [x](\n> >   <D&#38;E\\_main.tex:7>)',
    '> ![x](\n>   <D&#38;E\\_main.tex:7>)', '> > ![x](\n> >   <D&#38;E\\_main.tex:7>)']
    .map(text => ({ text, file: 'D&E/_main.tex' })),
  { text: externalChapter + ' chapters\\_main.tex\\#L7', file: 'chapters/_main.tex' },
  ...['\\:7\\:3', '&colon;7&#58;3'].map(marker =>
    ({ text: '[column](chapters\\_main.tex' + marker + ')', file: 'chapters/_main.tex', location: ':7:3' })),
  ...['\\#L7\\-L10', '\\:7\\-10', '&#35;L7&#45;L10'].map(marker =>
    ({ text: '[range](chapters\\_main.tex' + marker + ')', file: 'chapters/_main.tex', location: ':7-10' })),
  ...['see [details](https://example.org)', '**see** \\]( and ` ]( `'].map(label =>
    ({ text: '> ![' + label + '](\n>   <D&#38;E\\_main.tex:7>)', file: 'D&E/_main.tex' })),
  ...[['![Figure][full]', 'full'], ['![collapsed][]', 'collapsed'], ['![shortcut]', 'shortcut']].map(([image, id]) =>
    ({ text: image + '\n\n[' + id + ']: chapters\\_main.tex:7', file: 'chapters/_main.tex' })),
];
