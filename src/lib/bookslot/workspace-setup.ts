import type { Preferences, ServiceReconfirmationPolicy } from "./types.ts";
export type WorkspaceSetup = {
  name: string;
  slug: string;
  staffName: string;
  timezone: string;
  service: {
    name: string;
    duration: number;
    buffer: number;
    price: number;
    location?: string;
    description?: string;
    reconfirmation?: ServiceReconfirmationPolicy;
  };
  preferences: Preferences;
};
export type WorkspaceCreationResult = {
  id: string;
  staffId: string;
  serviceId: string;
  published: false;
  replayed?: boolean;
};
