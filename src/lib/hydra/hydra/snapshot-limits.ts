/**
 * Hydra's snapshot size limits and protocol-version type, kept standalone so
 * the KZG worker can load the accumulator without zod or Prisma behind it.
 */
export const MAX_HYDRA_SNAPSHOT_OUTPUTS = 32767;
export const MAX_HYDRA_241_SNAPSHOT_OUTPUTS = 4095;

export type HydraSnapshotProtocol = 'hydra-2.5.0' | 'hydra-2.4.1';
