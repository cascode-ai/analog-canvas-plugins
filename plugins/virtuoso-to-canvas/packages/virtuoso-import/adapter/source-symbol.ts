import {z} from 'zod';
import {digest, type Snapshot} from '../core/index.js';
import type {BlockSymbol, ExternalSubcircuitDefinition} from './generic-box.js';

type Master = Snapshot['symbols'][number];
type Point = {x:number; y:number};
type Primitive = {kind:'line'; from:Point; to:Point} |
  {kind:'polygon'; points:Point[]; stroke:'foreground'; fill:'none'};
const point = z.tuple([z.number().finite(), z.number().finite()]);
const shape = z.object({layer:z.string(), type:z.string(), points:z.array(point).nullish(), bbox:z.tuple([point,point]).nullish()});

function polygon(points:Point[]): Primitive { return {kind:'polygon', points, stroke:'foreground', fill:'none'}; }
function rectangle(a:Point, b:Point) { return polygon([a,{x:b.x,y:a.y},b,{x:a.x,y:b.y}]); }

function captured(definition:ExternalSubcircuitDefinition, layout:BlockSymbol, primitives:Primitive[]) {
  const symbol = {schemaVersion:1, id:layout.id, name:definition.name, viewBox:layout.viewBox,
    pins:layout.pins.map(pin => ({...pin,role:'hierarchical-port',presentation:{visibility:'visible'}})),
    primitives, variants:[]};
  return {symbol, circuitBinding:{definitionId:definition.id,
    terminals:definition.terminals.map(t => ({terminalId:t.id,pinName:t.name}))}};
}

export function sourceArtwork(master:Master, scale:number, definition:ExternalSubcircuitDefinition, box:BlockSymbol) {
  if (!Array.isArray(master.shapes)) return;
  const xy = ([x,y]:[number,number]) => ({x:x*scale+0,y:-y*scale+0});
  const primitives:Primitive[] = [], positions:Point[] = [];
  for (const raw of master.shapes) {
    if (raw?.layer !== 'device') continue;
    const parsed = shape.safeParse(raw);
    if (!parsed.success) return;
    const {type,points,bbox} = parsed.data;
    const vertices = (points ?? []).map(xy);
    if (type === 'rect' && bbox) {
      const a = xy(bbox[0]), b = xy(bbox[1]);
      primitives.push(rectangle(a,b)); positions.push(a,b);
    } else if (type === 'polygon' && vertices.length >= 3) {
      primitives.push(polygon(vertices)); positions.push(...vertices);
    } else if ((type === 'line' || type === 'path') && vertices.length >= 2) {
      for (let i=1; i<vertices.length; i++) primitives.push({kind:'line',from:vertices[i-1]!,to:vertices[i]!});
      positions.push(...vertices);
    } else return;
  }
  if (!primitives.length) return;
  const pins:BlockSymbol['pins'] = [];
  for (const pin of box.pins) {
    const terminal = master.terminals.find(t => t.name === pin.name);
    if (terminal?.pins.length !== 1) return;
    // The exporter records master pin positions in its identity transform.
    const figure = terminal.pins[0]!;
    const at = xy(figure.localCenter ?? figure.worldCenter);
    positions.push(at); pins.push({...pin,at});
  }
  const xs=positions.map(p => p.x), ys=positions.map(p => p.y);
  const x=Math.min(...xs), y=Math.min(...ys);
  const bounds={x,y,width:Math.max(...xs)-x,height:Math.max(...ys)-y};
  if (!bounds.width || !bounds.height) return;
  const id='virtuoso-source-'+digest([definition.id,primitives,pins]).slice(0,24);
  const layout={...box,id,viewBox:bounds,bounds,pins};
  return {layout, component:captured(definition,layout,primitives)};
}

// A mixed Project must capture its fallback boxes as well as its native and source artwork.
export function boxArtwork(definition:ExternalSubcircuitDefinition, box:BlockSymbol) {
  const {width,height}=definition.presentation.minimumBodySize;
  const primitives:Primitive[]=[rectangle({x:-width/2,y:-height/2},{x:width/2,y:height/2})];
  for (const {direction,at} of box.pins) {
    const to={...at};
    if (direction === 'west') to.x=-width/2;
    if (direction === 'east') to.x=width/2;
    if (direction === 'north') to.y=-height/2;
    if (direction === 'south') to.y=height/2;
    primitives.push({kind:'line',from:at,to});
  }
  return captured(definition,box,primitives);
}

