import { isUuid } from '#shared/validation/uuid.validation';
import type { OrderItem } from '../../../domain/order-item.types';
import type { OrderItemRow } from '../entities/order-item.entity';
import {
  CommercePersistenceInvariantError,
  isCommerceCurrency,
} from './commerce-persistence-values';
import { isNonnegativePostgresInteger } from './funding-account.persistence-mapper';

/** Maps the literal OrderItem row and validates the persisted values. */
export class OrderItemPersistenceMapper {
  public toRow(record: OrderItem): OrderItemRow {
    const row: OrderItemRow = {
      id: record.id,
      order_id: record.orderId,
      course_id: record.courseId,
      course_revision_id: record.courseRevisionId,
      unit_price_minor_units: record.unitPriceMinorUnits,
      currency_code: record.currencyCode,
      quantity: record.quantity,
      line_total_minor_units: record.lineTotalMinorUnits,
      position: record.position,
    };
    validateRow(row);
    return row;
  }

  public toRecord(row: OrderItemRow): OrderItem {
    validateRow(row);
    return {
      id: row.id,
      orderId: row.order_id,
      courseId: row.course_id,
      courseRevisionId: row.course_revision_id,
      unitPriceMinorUnits: row.unit_price_minor_units,
      currencyCode: row.currency_code,
      quantity: row.quantity,
      lineTotalMinorUnits: row.line_total_minor_units,
      position: row.position,
    };
  }
}

function validateRow(row: OrderItemRow): void {
  if (
    !isUuid(row.id) ||
    !isUuid(row.order_id) ||
    !isUuid(row.course_id) ||
    !isUuid(row.course_revision_id) ||
    !isNonnegativePostgresInteger(row.unit_price_minor_units) ||
    !isCommerceCurrency(row.currency_code) ||
    row.quantity !== 1 ||
    !isNonnegativePostgresInteger(row.line_total_minor_units) ||
    !isNonnegativePostgresInteger(row.position) ||
    row.line_total_minor_units !== row.unit_price_minor_units
  ) {
    throw new CommercePersistenceInvariantError();
  }
}
