import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {loadFullCatalog,catalogMarkdown} from '../dist/packages/virtuoso-import/adapter/index.js';
import {loadCanvasSymbols} from '../packages/virtuoso-import/engine/canvas_geometry.mjs';
test('full catalog covers the pinned Canvas symbols without claiming conversion support',async()=>{
  const root=fileURLToPath(new URL('../',import.meta.url));
  const catalog=await loadFullCatalog({root});
  assert.deepEqual(catalog.symbols.map(s=>s.id).sort(),loadCanvasSymbols().symbols.map(s=>s.symbolId).sort());
  assert(catalog.symbols.length>100);
  assert.equal(catalog.symbols.filter(s=>s.conversion==='supported').length,12);
  for(const symbol of ['npn','pnp']) {
    const entry=catalog.symbols.find(s=>s.id===symbol);
    assert.equal(entry.conversion,'supported');
    assert.deepEqual(entry.pins,['C','B','E']);
  }
  assert.equal(catalog.symbols.find(s=>s.id==='adc').conversion,'not-implemented');
  assert.equal(catalog.symbols.find(s=>s.id==='ground').conversion,'supported');
  assert.match(catalogMarkdown(catalog),/adc/);
});
