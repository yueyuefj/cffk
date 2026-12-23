import {
  acgCredentialsSchema,
  apiccCredentialsSchema,
  daxiCredentialsSchema,
  didipifaCredentialsSchema,
  dujiaoNextCredentialsSchema,
  lieyingCredentialsSchema,
  supplierFixedProtocolVersions,
  type SupplierProvider,
} from "../schema";
import { AcgAdapter } from "./acg";
import { AcgV311Adapter } from "./acg-v3.1.1";
import { ApiccAdapter } from "./apicc";
import { DaxiAdapter } from "./daxi";
import { DidipifaAdapter } from "./didipifa";
import { DujiaoNextAdapter } from "./dujiao-next";
import { LieyingAdapter } from "./lieying";
import type { SupplierAdapter } from "./types";

export function createSupplierAdapter(input: {
  provider: SupplierProvider;
  protocolVersion: string;
  baseUrl: string;
  credentials: unknown;
  currency: string;
  currencyDecimals: number;
  fetcher?: typeof fetch;
  now?: () => number;
}): SupplierAdapter {
  if (input.provider === "acg") {
    const credentials = acgCredentialsSchema.parse(input.credentials);
    if (input.protocolVersion === "acg_v3.1.2_plus") return new AcgAdapter({ ...input, ...credentials });
    if (input.protocolVersion === "acg_v3.1.1") return new AcgV311Adapter({ ...input, ...credentials });
    throw new Error("supplier_protocol_version_invalid");
  }
  if (input.protocolVersion !== supplierFixedProtocolVersions[input.provider]) {
    throw new Error("supplier_protocol_version_invalid");
  }
  switch (input.provider) {
    case "dujiao_next":
      return new DujiaoNextAdapter({ ...input, ...dujiaoNextCredentialsSchema.parse(input.credentials) });
    case "didipifa":
      return new DidipifaAdapter({ ...input, ...didipifaCredentialsSchema.parse(input.credentials) });
    case "daxi":
      return new DaxiAdapter({ ...input, ...daxiCredentialsSchema.parse(input.credentials) });
    case "lieying":
      return new LieyingAdapter({ ...input, ...lieyingCredentialsSchema.parse(input.credentials) });
    case "apicc":
      return new ApiccAdapter({ ...input, ...apiccCredentialsSchema.parse(input.credentials) });
  }
}
