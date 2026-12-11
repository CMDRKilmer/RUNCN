interface RefinedPrunConfig {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  userData: any;
  userDataLoadFailed?: boolean;
  userDataLoadError?: string;
  secretsLoadFailed?: boolean;
  version: string;
  url: {
    manifest: string;
    allplanets: string;
    planetsOrbit: string;
    starMasses: string;
    starConnections: string;
    gateways?: string;
    planetEnv: string;
    stationData: string;
    stlSegments: string;
    transitSpeedTable: string;
  };
}
