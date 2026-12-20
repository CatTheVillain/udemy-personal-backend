import type {
  SetEnrollmentOrganizationInput,
  SetEnrollmentOrganizationResult,
} from '../contracts/learning-organization.contracts';
import type { LearningTransactionPort } from '../interfaces/learning-transaction.port';

/** Coordinates the organization-only transition under the Enrollment row lock. */
export class LearningOrganizationService {
  public constructor(private readonly transaction: LearningTransactionPort) {}

  public execute(input: SetEnrollmentOrganizationInput): Promise<SetEnrollmentOrganizationResult> {
    return this.transaction.run((scope) => scope.enrollmentRepository.setOrganization(input));
  }
}
