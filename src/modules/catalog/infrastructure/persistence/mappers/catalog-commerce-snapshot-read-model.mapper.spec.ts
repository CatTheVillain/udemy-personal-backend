import { CatalogSnapshotsFailure } from '../../../application/contracts/catalog-commerce-snapshot.contracts';
import {
  CatalogCommerceCoursePresentReadModel,
  CatalogCommercePublicationHistoryRawFact,
  CatalogCommerceVisibilityEventRawFact,
  CatalogCommerceVisibilityStateRawFact,
} from '../read-models/catalog-commerce-snapshot-read-model';
import { CatalogCommerceSnapshotReadModelMapper } from './catalog-commerce-snapshot-read-model.mapper';

const courseId = '11111111-1111-4111-8111-111111111111';
const revisionId = '22222222-2222-4222-8222-222222222222';
const historyId = '33333333-3333-4333-8333-333333333333';
const stableLessonId = '44444444-4444-4444-8444-444444444444';
const laterHistoryId = '55555555-5555-4555-8555-555555555555';
const priorRevisionId = '77777777-7777-4777-8777-777777777777';

type PublicationTransitionKind = 'LATER_PUBLICATION' | 'ROLLBACK';

interface ModeratedVisibility {
  readonly affectedStableLessonIds: readonly string[];
  readonly listingReason: 'NONE' | 'OUTDATED';
  readonly listingState: 'LISTED' | 'UNLISTED';
  readonly restrictionReason: 'NONE' | 'SIGNIFICANT_ERROR' | 'DANGEROUS_OR_RIGHTS';
  readonly restrictionScope: 'NONE' | 'WHOLE_COURSE' | 'AFFECTED_LESSONS';
}

describe('CatalogCommerceSnapshotReadModelMapper', () => {
  it.each([
    [
      'a legal pre-marker first publication',
      validLegacyModel(),
      {
        kind: 'FAILURE',
        reason: 'COURSE_NOT_PURCHASABLE',
        courseId,
      },
    ],
    [
      'a malformed matching provenance identifier',
      validInitialModel({
        rawPublicListing: { courseId: 'not-a-uuid', publicationHistoryId: 'not-a-uuid' },
      }),
      corruption(),
    ],
    [
      'a foreign selected revision',
      validInitialModel({
        rawSelectedRevision: {
          revisionId,
          courseId: '55555555-5555-4555-8555-555555555555',
          kind: 'INITIAL',
          lifecycleState: 'ACCEPTED',
        },
      }),
      corruption(),
    ],
    [
      'a duplicate known stable lesson',
      validInitialModel({
        rawKnownStableLessonIds: {
          courseId,
          stableLessonIds: [stableLessonId, stableLessonId],
        },
      }),
      corruption(),
    ],
    [
      'a malformed latest history version',
      validInitialModel({
        rawLatestPublicationHistory: history({ courseVersion: 0 }),
      }),
      corruption(),
    ],
    [
      'a stale visibility state after a carried publication',
      validInitialModel({
        rawCourse: { courseId, version: 2 },
        rawVisibilityState: initialState({ courseVersion: 1 }),
      }),
      corruption(),
    ],
    [
      'an orphan visibility event',
      validLegacyModel({
        rawVisibilityLatestEvent: moderationEvent(),
      }),
      corruption(),
    ],
    [
      'a later publication without visibility facts',
      validLegacyModel({
        rawLatestPublicationHistory: history({
          transitionKind: 'LATER_PUBLICATION',
          previousPublishedRevisionId: revisionId,
        }),
      }),
      corruption(),
    ],
  ])('%s maps to the required failure', (_caseName, readModel, expected) => {
    expect(CatalogCommerceSnapshotReadModelMapper.map({ readModel })).toEqual(expected);
  });

  it('maps a trusted listed initial publication to its immutable priced snapshot', () => {
    expect(CatalogCommerceSnapshotReadModelMapper.map({ readModel: validInitialModel() })).toEqual({
      courseId,
      courseRevisionId: revisionId,
      priceMinorUnits: 42,
      currencyCode: 'USD',
    });
  });

  it.each([
    [
      'unlisted visibility',
      validModeratedModel({
        affectedStableLessonIds: [],
        listingState: 'UNLISTED',
        listingReason: 'OUTDATED',
        restrictionScope: 'NONE',
        restrictionReason: 'NONE',
      }),
      { kind: 'FAILURE', reason: 'COURSE_NOT_PURCHASABLE', courseId },
      { amount: 1.5, currency: 'USD' },
    ],
    [
      'whole-course visibility',
      validModeratedModel({
        affectedStableLessonIds: [],
        listingState: 'LISTED',
        listingReason: 'NONE',
        restrictionScope: 'WHOLE_COURSE',
        restrictionReason: 'SIGNIFICANT_ERROR',
      }),
      { kind: 'FAILURE', reason: 'COURSE_RESTRICTED', courseId },
      { amount: 42, currency: 'usd' },
    ],
  ])(
    'checks price integrity before %s',
    (_caseName, trustedReadModel, ordinaryFailure, invalidPrice) => {
      expect(CatalogCommerceSnapshotReadModelMapper.map({ readModel: trustedReadModel })).toEqual(
        ordinaryFailure,
      );
      expect(
        CatalogCommerceSnapshotReadModelMapper.map({
          readModel: { ...trustedReadModel, rawSelectedPrice: invalidPrice },
        }),
      ).toEqual(corruption());
    },
  );

  it.each(['LATER_PUBLICATION', 'ROLLBACK'] as const)(
    'keeps a carried trusted visibility state ordinary when current pointer is null after %s',
    (transitionKind) => {
      const readModel = validNullCurrentWithCarriedState(transitionKind);

      expect(CatalogCommerceSnapshotReadModelMapper.map({ readModel })).toEqual({
        kind: 'FAILURE',
        reason: 'COURSE_NOT_PURCHASABLE',
        courseId,
      });
    },
  );

  it('rejects a null current pointer after later publication when its required visibility state is absent', () => {
    const carried = validNullCurrentWithCarriedState('LATER_PUBLICATION');
    const readModel = {
      ...carried,
      rawVisibilityState: null,
      rawVisibilityMarkerHistory: null,
    };

    expect(CatalogCommerceSnapshotReadModelMapper.map({ readModel })).toEqual(corruption());
  });

  it('does not deny a trusted affected-lesson restriction by itself', () => {
    const readModel = validModeratedAffectedModel();

    expect(CatalogCommerceSnapshotReadModelMapper.map({ readModel })).toEqual({
      courseId,
      courseRevisionId: revisionId,
      priceMinorUnits: 42,
      currencyCode: 'USD',
    });
  });

  it('rejects a state-keyed marker history after moderation while retaining the durable listing', () => {
    const readModel = validModeratedAffectedModel({
      rawVisibilityMarkerHistory: history(),
    });

    expect(readModel.rawPublicListing).toEqual({ courseId, publicationHistoryId: historyId });
    expect(CatalogCommerceSnapshotReadModelMapper.map({ readModel })).toEqual(corruption());
  });
});

function validLegacyModel(
  overrides: Partial<CatalogCommerceCoursePresentReadModel> = {},
): CatalogCommerceCoursePresentReadModel {
  return {
    ...validInitialModel(),
    rawPublicListing: null,
    rawVisibilityState: null,
    rawVisibilityMarkerHistory: null,
    rawVisibilityCurrentEvent: null,
    rawVisibilityLatestEvent: null,
    rawVisibilityAffectedLessons: [],
    ...overrides,
  };
}

function validInitialModel(
  overrides: Partial<CatalogCommerceCoursePresentReadModel> = {},
): CatalogCommerceCoursePresentReadModel {
  return {
    kind: 'COURSE_PRESENT',
    requestedCourseId: courseId,
    rawCourse: { courseId, version: 1 },
    rawCurrentPointer: { selectedRevisionId: revisionId },
    rawSelectedRevision: {
      revisionId,
      courseId,
      kind: 'INITIAL',
      lifecycleState: 'ACCEPTED',
    },
    rawSelectedRevisionSeal: { courseRevisionId: revisionId },
    rawLatestPublicationHistory: history(),
    rawSelectedPrice: { amount: 42, currency: 'USD' },
    rawPublicListing: { courseId, publicationHistoryId: historyId },
    rawVisibilityState: initialState(),
    rawVisibilityMarkerHistory: history(),
    rawVisibilityCurrentEvent: null,
    rawVisibilityLatestEvent: null,
    rawVisibilityAffectedLessons: [],
    rawKnownStableLessonIds: { courseId, stableLessonIds: [stableLessonId] },
    ...overrides,
  };
}

function validModeratedAffectedModel(
  overrides: Partial<CatalogCommerceCoursePresentReadModel> = {},
): CatalogCommerceCoursePresentReadModel {
  return validModeratedModel(
    {
      affectedStableLessonIds: [stableLessonId],
      listingState: 'LISTED',
      listingReason: 'NONE',
      restrictionScope: 'AFFECTED_LESSONS',
      restrictionReason: 'SIGNIFICANT_ERROR',
    },
    overrides,
  );
}

function validModeratedModel(
  visibility: ModeratedVisibility,
  overrides: Partial<CatalogCommerceCoursePresentReadModel> = {},
): CatalogCommerceCoursePresentReadModel {
  const eventId = '66666666-6666-4666-8666-666666666666';
  return validInitialModel({
    rawCourse: { courseId, version: 2 },
    rawVisibilityState: {
      ...initialState(),
      sourceKind: 'MODERATION_EVENT',
      markerHistoryId: null,
      currentEventId: eventId,
      courseVersion: 2,
      listingState: visibility.listingState,
      listingReason: visibility.listingReason,
      restrictionScope: visibility.restrictionScope,
      restrictionReason: visibility.restrictionReason,
    },
    rawVisibilityMarkerHistory: null,
    rawVisibilityCurrentEvent: moderationEvent({
      eventId,
      expectedCourseVersion: 1,
      resultingCourseVersion: 2,
      afterListingState: visibility.listingState,
      afterListingReason: visibility.listingReason,
      afterRestrictionScope: visibility.restrictionScope,
      afterRestrictionReason: visibility.restrictionReason,
      affectedLessonCount: visibility.affectedStableLessonIds.length,
    }),
    rawVisibilityLatestEvent: moderationEvent({
      eventId,
      expectedCourseVersion: 1,
      resultingCourseVersion: 2,
      afterListingState: visibility.listingState,
      afterListingReason: visibility.listingReason,
      afterRestrictionScope: visibility.restrictionScope,
      afterRestrictionReason: visibility.restrictionReason,
      affectedLessonCount: visibility.affectedStableLessonIds.length,
    }),
    rawVisibilityAffectedLessons: visibility.affectedStableLessonIds.map((stableLessonId) => ({
      eventId,
      stableLessonId,
    })),
    ...overrides,
  });
}

function validNullCurrentWithCarriedState(
  transitionKind: PublicationTransitionKind,
): CatalogCommerceCoursePresentReadModel {
  return validInitialModel({
    rawCourse: { courseId, version: 2 },
    rawCurrentPointer: { selectedRevisionId: null },
    rawSelectedRevision: null,
    rawSelectedRevisionSeal: null,
    rawSelectedPrice: null,
    rawLatestPublicationHistory: history({
      historyId: laterHistoryId,
      courseVersion: 2,
      previousPublishedRevisionId: priorRevisionId,
      transitionKind,
    }),
    rawVisibilityState: initialState({ courseVersion: 2 }),
  });
}

function history(
  overrides: {
    readonly courseVersion?: unknown;
    readonly historyId?: unknown;
    readonly publishedRevisionId?: unknown;
    readonly previousPublishedRevisionId?: unknown;
    readonly transitionKind?: unknown;
  } = {},
): CatalogCommercePublicationHistoryRawFact {
  return {
    historyId,
    courseId,
    publishedRevisionId: revisionId,
    previousPublishedRevisionId: null,
    courseVersion: 1,
    transitionKind: 'FIRST_PUBLICATION',
    ...overrides,
  };
}

function initialState(
  overrides: {
    readonly courseVersion?: unknown;
    readonly listingState?: unknown;
    readonly listingReason?: unknown;
    readonly restrictionScope?: unknown;
    readonly restrictionReason?: unknown;
  } = {},
): CatalogCommerceVisibilityStateRawFact {
  return {
    courseId,
    listingState: 'LISTED',
    listingReason: 'NONE',
    restrictionScope: 'NONE',
    restrictionReason: 'NONE',
    courseVersion: 1,
    currentEventId: null,
    markerHistoryId: historyId,
    sourceKind: 'INITIAL_MARKER',
    ...overrides,
  };
}

function moderationEvent(
  overrides: {
    readonly afterListingReason?: unknown;
    readonly afterListingState?: unknown;
    readonly afterRestrictionReason?: unknown;
    readonly afterRestrictionScope?: unknown;
    readonly affectedLessonCount?: unknown;
    readonly eventId?: string;
    readonly expectedCourseVersion?: unknown;
    readonly resultingCourseVersion?: unknown;
  } = {},
): CatalogCommerceVisibilityEventRawFact {
  return {
    eventId: '66666666-6666-4666-8666-666666666666',
    courseId,
    expectedCourseVersion: 0,
    resultingCourseVersion: 1,
    afterListingState: 'LISTED',
    afterListingReason: 'NONE',
    afterRestrictionScope: 'AFFECTED_LESSONS',
    afterRestrictionReason: 'SIGNIFICANT_ERROR',
    affectedLessonCount: 1,
    ...overrides,
  };
}

function corruption(): CatalogSnapshotsFailure {
  return {
    kind: 'FAILURE',
    reason: 'CATALOG_SNAPSHOT_CORRUPT',
    courseId,
  };
}
