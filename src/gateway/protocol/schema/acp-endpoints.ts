import { Type } from "@sinclair/typebox";
import { NonEmptyString } from "./primitives.js";

export const AcpEndpointsListParamsSchema = Type.Object({}, { additionalProperties: false });

export const AcpEndpointsPatchParamsSchema = Type.Object(
  {
    endpointId: NonEmptyString,
    baseUrl: NonEmptyString,
    wsPath: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
    wsUrl: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
    label: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
    tags: Type.Optional(Type.Union([Type.Array(Type.String()), Type.Null()])),
  },
  { additionalProperties: false },
);

export const AcpEndpointsDeleteParamsSchema = Type.Object(
  {
    endpointId: NonEmptyString,
  },
  { additionalProperties: false },
);

export const AcpEndpointsSyncParamsSchema = Type.Object(
  {
    controlPlaneUrl: NonEmptyString,
    removeStale: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
