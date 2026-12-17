import test from 'node:test';import assert from 'node:assert/strict';
import {sanitizePhoneInput as s,cleanPhone,validateEntry} from '../../../src/utils/entryValidation.js';
test('x',()=>{for(const [i,o] of [['+91 98765 43210','9876543210'],['919876543210','9876543210'],['09876543210','9876543210'],['98765432109999','9876543210'],['98ab76','9876'],['','']])assert.equal(s(i),o,i);});
