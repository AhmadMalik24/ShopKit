import test from 'node:test';
import assert from 'node:assert/strict';
import {createProductSchema,updateProductSchema} from '../src/api/validations/productValidation.js';
test('stock accepts zero, counts and untracked quantities and rejects invalid counts',()=>{
 for(const stock of [0,150,2147483647,null]) {
  assert.equal(createProductSchema.validate({name:'Test',price:10,stock}).error,undefined);
  assert.equal(updateProductSchema.validate({stock}).error,undefined);
 }
 for(const stock of [-1,0.5,2147483648,'invalid']) assert.ok(updateProductSchema.validate({stock}).error);
 assert.equal(updateProductSchema.validate({name:'Test'}).value.stock,undefined);
});
