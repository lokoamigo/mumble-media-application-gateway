// Regenerates src/ice/MumbleServer.cjs from Mumble's Slice file.
import { execFileSync } from 'node:child_process';
import { renameSync } from 'node:fs';
import { createRequire } from 'node:module';
const { slice2js, sliceDir } = createRequire(import.meta.url)('slice2js');
execFileSync(slice2js, [`-I${sliceDir}`, '--output-dir', 'src/ice', 'src/ice/MumbleServer.ice'], { stdio: 'inherit' });
renameSync('src/ice/MumbleServer.js', 'src/ice/MumbleServer.cjs');
