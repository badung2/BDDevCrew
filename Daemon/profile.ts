import os from 'node:os';
import path from 'node:path';

// BDDevCrew data is separate from the Windows account and its harness config folders.
export const crewProfile = process.env.BDDEVCREW_HOME || path.join(os.homedir(), '.BDDevCrew');
