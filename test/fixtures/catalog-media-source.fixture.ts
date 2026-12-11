import { DataSource } from 'typeorm';

const VIDEO_SHA256 = 'a'.repeat(64);
const PDF_SHA256 = 'b'.repeat(64);
const RAW_HTML = '<em>literal HTML marker</em>';
const TEXT_MARKDOWN = `# Text control\n\n${RAW_HTML}\n\n[Safe link](https://example.test/source)`;

const VIDEO_SOURCE = {
  kind: 'NEW_FILE',
  contentKind: 'VIDEO',
  expectedSha256: VIDEO_SHA256,
  expectedByteLength: 2048,
};

const PDF_SOURCE = {
  kind: 'NEW_FILE',
  contentKind: 'PDF',
  expectedSha256: PDF_SHA256,
  expectedByteLength: 1024,
};

export const TEXT_SOURCE_LESSON = {
  title: 'New text',
  order: 2,
  mediaSource: { kind: 'NEW_TEXT', markdown: TEXT_MARKDOWN },
};

export const MEDIA_SOURCE_LESSONS = [
  { title: 'New video', order: 0, mediaSource: VIDEO_SOURCE },
  { title: 'New document', order: 1, mediaSource: PDF_SOURCE },
  TEXT_SOURCE_LESSON,
];

export const INVALID_MEDIA_SOURCE_LESSONS = [
  { title: 'Null source', order: 3, mediaSource: null },
  { title: 'String source', order: 3, mediaSource: 'NEW_FILE' },
  { title: 'Array source', order: 3, mediaSource: [VIDEO_SOURCE] },
  { title: 'Unknown variant', order: 3, mediaSource: { ...VIDEO_SOURCE, kind: 'new_file' } },
  { title: 'Missing fields', order: 3, mediaSource: { kind: 'NEW_FILE', contentKind: 'VIDEO' } },
  { title: 'Wrong file type', order: 3, mediaSource: { ...VIDEO_SOURCE, contentKind: 'TEXT' } },
  { title: 'Extra field', order: 3, mediaSource: { ...VIDEO_SOURCE, active: true } },
  { title: 'Mixed variant', order: 3, mediaSource: { ...VIDEO_SOURCE, markdown: 'Text' } },
  { title: 'Flat declaration', order: 3, ...VIDEO_SOURCE },
  {
    title: 'Sibling null provenance',
    order: 3,
    mediaSource: VIDEO_SOURCE,
    contentProvenanceId: null,
  },
  {
    title: 'Sibling opaque provenance',
    order: 3,
    mediaSource: VIDEO_SOURCE,
    contentProvenanceId: 'Opaque',
  },
  { title: 'Blank TEXT', order: 3, mediaSource: { kind: 'NEW_TEXT', markdown: ' \n ' } },
  {
    title: 'Oversized UTF-8 TEXT',
    order: 3,
    mediaSource: { kind: 'NEW_TEXT', markdown: 'é'.repeat(8193) },
  },
  {
    title: 'Disallowed link scheme',
    order: 3,
    mediaSource: { kind: 'NEW_TEXT', markdown: '[Link](http://example.test/source)' },
  },
  {
    title: 'Disallowed image node',
    order: 3,
    mediaSource: { kind: 'NEW_TEXT', markdown: '![Image](https://example.test/image)' },
  },
];

export interface CatalogMediaMembershipRow {
  readonly stable_lesson_id: string;
  readonly content_provenance_id: string | null;
}

interface MediaAuthoringTarget {
  readonly courseId: string;
  readonly revisionId: string;
}

export async function readMediaMemberships(
  observer: DataSource,
  schema: string,
  revisionId: string,
): Promise<readonly CatalogMediaMembershipRow[]> {
  return observer.query(
    `SELECT stable_lesson_id, content_provenance_id
     FROM "${schema}".catalog_course_revision_lessons
     WHERE course_revision_id = $1 ORDER BY lesson_order`,
    [revisionId],
  );
}

export async function readMediaAuthoringRowCounts(
  observer: DataSource,
  schema: string,
): Promise<unknown> {
  return observer.query(
    `SELECT (SELECT COUNT(*) FROM "${schema}".catalog_courses) AS courses,
            (SELECT COUNT(*) FROM "${schema}".catalog_course_revisions) AS revisions,
            (SELECT COUNT(*) FROM "${schema}".catalog_course_revision_lessons) AS lessons,
            (SELECT COUNT(*) FROM "${schema}".media_source_associations) AS associations,
            (SELECT COUNT(*) FROM "${schema}".media_file_operations) AS operations`,
  );
}

export async function expectCatalogMediaSources(
  observer: DataSource,
  schema: string,
  target: MediaAuthoringTarget,
): Promise<void> {
  const result = await observer.query(
    `SELECT lesson.lesson_order, source.content_kind, source.content_ref,
            source.binding_version::text AS binding_version, source.text_document,
            operation.state, operation.generation_id, operation.expected_sha256,
            operation.expected_byte_length::text AS expected_byte_length
     FROM "${schema}".catalog_course_revision_lessons lesson
     JOIN "${schema}".media_source_associations source
       ON source.course_revision_id = lesson.course_revision_id
       AND source.stable_lesson_id = lesson.stable_lesson_id
       AND source.content_provenance_id = lesson.content_provenance_id
     LEFT JOIN "${schema}".media_file_operations operation ON operation.association_id = source.id
     WHERE lesson.course_revision_id = $1 AND source.course_id = $2
     ORDER BY lesson.lesson_order`,
    [target.revisionId, target.courseId],
  );

  expect(result).toEqual([
    {
      lesson_order: 0,
      content_kind: 'VIDEO',
      content_ref: expect.stringMatching(/^.{1,512}$/),
      binding_version: '0',
      text_document: null,
      state: 'PENDING',
      generation_id: expect.stringMatching(/.+/),
      expected_sha256: VIDEO_SHA256,
      expected_byte_length: '2048',
    },
    {
      lesson_order: 1,
      content_kind: 'PDF',
      content_ref: expect.stringMatching(/^.{1,512}$/),
      binding_version: '0',
      text_document: null,
      state: 'PENDING',
      generation_id: expect.stringMatching(/.+/),
      expected_sha256: PDF_SHA256,
      expected_byte_length: '1024',
    },
    {
      lesson_order: 2,
      content_kind: 'TEXT',
      content_ref: expect.stringMatching(/^.{1,512}$/),
      binding_version: '0',
      text_document: {
        blocks: [
          { kind: 'heading', level: 1, children: [{ kind: 'text', value: 'Text control' }] },
          { kind: 'paragraph', children: [{ kind: 'text', value: RAW_HTML }] },
          {
            kind: 'paragraph',
            children: [
              {
                kind: 'link',
                href: 'https://example.test/source',
                children: [{ kind: 'text', value: 'Safe link' }],
              },
            ],
          },
        ],
      },
      state: null,
      generation_id: null,
      expected_sha256: null,
      expected_byte_length: null,
    },
  ]);
  expect(result[0]?.generation_id).not.toBe(result[1]?.generation_id);
}
