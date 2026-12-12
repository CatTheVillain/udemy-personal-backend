/** The acquisition ID has already been bound to different immutable facts. */
export class AcquisitionBindingConflict extends Error {
  public readonly code = 'acquisition_binding_conflict';

  public constructor() {
    super('Acquisition binding conflicts with the existing enrollment.');
    this.name = 'AcquisitionBindingConflict';
  }
}

/** A repeated revocation does not match the original committed provenance. */
export class AcquisitionRevocationConflict extends Error {
  public constructor() {
    super('Acquisition revocation conflicts with the existing enrollment.');
    this.name = 'AcquisitionRevocationConflict';
  }
}
