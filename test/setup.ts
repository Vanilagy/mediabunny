import { THROW_ON_LEAK } from '../src/misc.js';

(globalThis as Record<symbol, unknown>)[THROW_ON_LEAK] = true;
