import { parseMediaMarkdown } from './media-markdown';

describe('parseMediaMarkdown authoring syntax', () => {
  it('preserves a hash attached to a heading word', () => {
    expect(parseMediaMarkdown('## C#')).toStrictEqual({
      blocks: [{ kind: 'heading', level: 2, children: [{ kind: 'text', value: 'C#' }] }],
    });
  });

  it('consumes heading closing markers separated by whitespace', () => {
    expect(parseMediaMarkdown('## C# ###  ')).toStrictEqual({
      blocks: [{ kind: 'heading', level: 2, children: [{ kind: 'text', value: 'C#' }] }],
    });
  });

  it('preserves marker lines that are over-indented, too short, or of the wrong fence type', () => {
    const source = ['~~~~', '    ~~~~', '   ~~~', '   ````', '   ~~~~~', 'Next'].join('\n');

    expect(parseMediaMarkdown(source)).toStrictEqual({
      blocks: [
        { kind: 'code_block', value: '    ~~~~\n   ~~~\n   ````' },
        { kind: 'paragraph', children: [{ kind: 'text', value: 'Next' }] },
      ],
    });
  });

  it('preserves a full HTTPS destination with nested parentheses', () => {
    expect(parseMediaMarkdown('[Guide](https://example.com/a(b(c)d)e) next')).toStrictEqual({
      blocks: [
        {
          kind: 'paragraph',
          children: [
            {
              kind: 'link',
              href: 'https://example.com/a(b(c)d)e',
              children: [{ kind: 'text', value: 'Guide' }],
            },
            { kind: 'text', value: ' next' },
          ],
        },
      ],
    });
  });

  it('preserves a nested destination containing a literal emphasis delimiter', () => {
    const source = '*See [Guide](https://example.com/a(b*c)) next*';

    expect(parseMediaMarkdown(source)).toStrictEqual({
      blocks: [
        {
          kind: 'paragraph',
          children: [
            {
              kind: 'emphasis',
              children: [
                { kind: 'text', value: 'See ' },
                {
                  kind: 'link',
                  href: 'https://example.com/a(b*c)',
                  children: [{ kind: 'text', value: 'Guide' }],
                },
                { kind: 'text', value: ' next' },
              ],
            },
          ],
        },
      ],
    });
  });

  it('rejects a link with an unclosed destination after a nested pair', () => {
    expect(parseMediaMarkdown('See [Guide](https://example.com/a(b)')).toBeNull();
  });

  it.each([
    'http://example.com/a(b)',
    'https://reader@example.com/a(b)',
    'https://example.com/a(b c)',
  ])('rejects unsafe link destination %s even with balanced parentheses', (destination) => {
    expect(parseMediaMarkdown(`[Guide](${destination})`)).toBeNull();
  });

  it('rejects an HTTPS authority with an out-of-range port inside emphasis', () => {
    expect(parseMediaMarkdown('*See [Guide](https://example.com:65536/guide) next*')).toBeNull();
  });

  it('keeps an emphasis closer in a label when the following authority is invalid', () => {
    const source = '*See [Guide*](https://example.com:65536/guide)';

    expect(parseMediaMarkdown(source)).toStrictEqual({
      blocks: [
        {
          kind: 'paragraph',
          children: [
            { kind: 'emphasis', children: [{ kind: 'text', value: 'See [Guide' }] },
            { kind: 'text', value: '](https://example.com:65536/guide)' },
          ],
        },
      ],
    });
  });

  it('canonicalizes a mixed-case host-only HTTPS link inside emphasis', () => {
    expect(parseMediaMarkdown('*[Guide](HTTPS://EXAMPLE.COM)*')).toStrictEqual({
      blocks: [
        {
          kind: 'paragraph',
          children: [
            {
              kind: 'emphasis',
              children: [
                {
                  kind: 'link',
                  href: 'https://example.com/',
                  children: [{ kind: 'text', value: 'Guide' }],
                },
              ],
            },
          ],
        },
      ],
    });
  });

  it('keeps emphasis open past a delimiter in a literal code span', () => {
    expect(parseMediaMarkdown('*Use `a*b` here*')).toStrictEqual({
      blocks: [
        {
          kind: 'paragraph',
          children: [
            {
              kind: 'emphasis',
              children: [
                { kind: 'text', value: 'Use ' },
                { kind: 'code', value: 'a*b' },
                { kind: 'text', value: ' here' },
              ],
            },
          ],
        },
      ],
    });
  });

  it.each([
    {
      position: 'link label',
      source: '*Read [Guide`](https://example.com/guide)* `help`',
      label: 'Guide`',
      href: 'https://example.com/guide',
    },
    {
      position: 'URL fragment',
      source: '*Read [Guide](https://example.com/guide#tips`)* `help`',
      label: 'Guide',
      href: 'https://example.com/guide#tips%60',
    },
  ])(
    'keeps following code outside emphasis after a literal backtick in the $position',
    ({ source, label, href }) => {
      expect(parseMediaMarkdown(source)).toStrictEqual({
        blocks: [
          {
            kind: 'paragraph',
            children: [
              {
                kind: 'emphasis',
                children: [
                  { kind: 'text', value: 'Read ' },
                  { kind: 'link', href, children: [{ kind: 'text', value: label }] },
                ],
              },
              { kind: 'text', value: ' ' },
              { kind: 'code', value: 'help' },
            ],
          },
        ],
      });
    },
  );

  it.each([
    {
      parity: 'odd',
      source: '[Guide\\] notes](https://example.com/guide)',
      label: 'Guide] notes',
    },
    {
      parity: 'even',
      source: '[Guide\\\\](https://example.com/guide)',
      label: 'Guide\\',
    },
  ])('reads a link label with an $parity number of backslashes', ({ source, label }) => {
    expect(parseMediaMarkdown(source)).toStrictEqual({
      blocks: [
        {
          kind: 'paragraph',
          children: [
            {
              kind: 'link',
              href: 'https://example.com/guide',
              children: [{ kind: 'text', value: label }],
            },
          ],
        },
      ],
    });
  });

  it('preserves bracketed prose missing its closing bracket', () => {
    const source = 'Read the [draft notes';

    expect(parseMediaMarkdown(source)).toStrictEqual({
      blocks: [{ kind: 'paragraph', children: [{ kind: 'text', value: source }] }],
    });
  });

  it('keeps both links after whitespace prevents emphasis', () => {
    const source =
      'Tip: * Read [Guide](https://example.com/guide) and [Notes](https://example.com/notes)*';

    expect(parseMediaMarkdown(source)).toStrictEqual({
      blocks: [
        {
          kind: 'paragraph',
          children: [
            { kind: 'text', value: 'Tip: * Read ' },
            {
              kind: 'link',
              href: 'https://example.com/guide',
              children: [{ kind: 'text', value: 'Guide' }],
            },
            { kind: 'text', value: ' and ' },
            {
              kind: 'link',
              href: 'https://example.com/notes',
              children: [{ kind: 'text', value: 'Notes' }],
            },
            { kind: 'text', value: '*' },
          ],
        },
      ],
    });
  });
});
