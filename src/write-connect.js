// Build step: writes connect.ps1 from its single source.
import fs from 'node:fs';
import { connectScript } from './setup-script.js';

fs.writeFileSync(new URL('../connect.ps1', import.meta.url), connectScript());
