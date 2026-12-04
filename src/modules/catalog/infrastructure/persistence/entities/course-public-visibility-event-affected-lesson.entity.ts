import { Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'catalog_course_public_visibility_event_affected_lessons' })
export class CoursePublicVisibilityEventAffectedLessonEntity {
  @PrimaryColumn({ name: 'event_id', type: 'uuid' }) public eventId!: string;
  @PrimaryColumn({ name: 'stable_lesson_id', type: 'uuid' }) public stableLessonId!: string;
}
