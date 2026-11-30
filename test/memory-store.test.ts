import { MemoryStore } from '../src/index.js';
import { storeConformance } from './conformance/store.js';

storeConformance('MemoryStore', (options) => Promise.resolve(new MemoryStore(options)));
