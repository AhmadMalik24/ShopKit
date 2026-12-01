import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePagination, pageOptions, pageEnvelope } from '../src/utils/pagination.js';
test('legacy requests retain full response and opt-in defaults to five', () => {
 assert.equal(parsePagination({}), null);
 assert.deepEqual(parsePagination({offset:'0'}),{limit:5,offset:0});
 assert.deepEqual(pageOptions({limit:5,offset:10}),{limit:6,offset:10});
 assert.equal(pageEnvelope([1,2],null).pagination,undefined);
});
test('invalid, repeated, fractional and excessive parameters are rejected', () => {
 for(const query of [{limit:'0'},{limit:'101'},{offset:'-1'},{limit:'1.5'},{limit:['5','6']},{offset:'1000001'},{limit:'5x'},{offset:''}]) {
  assert.throws(()=>parsePagination(query),error=>error.status===400 && error.code==='invalid_pagination');
 }
});
test('lookahead is omitted and advances offset, including final and empty pages', () => {
 const first=pageEnvelope([1,2,3,4,5,6],{limit:5,offset:0});
 assert.deepEqual(first.data,[1,2,3,4,5]);assert.equal(first.pagination.nextOffset,5);
 const last=pageEnvelope([6],{limit:5,offset:5});assert.equal(last.pagination.hasMore,false);assert.equal(last.pagination.nextOffset,null);
 assert.equal(pageEnvelope([],{limit:5,offset:500}).pagination.count,0);
});
