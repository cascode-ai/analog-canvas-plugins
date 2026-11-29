import {BackendError, digest, stable, type Snapshot, type Mapping} from '../core/index.js';
import {boxTerminalOrder, externalName, type ExternalNameSource} from '../core/gate-interface.js';
import {boundBoxArtwork, boxArtwork, describeShapes, sourceArtwork} from './source-symbol.js';

type Side = 'west'|'east'|'north'|'south';
export interface ExternalSubcircuitDefinition {
  id: string;
  name: string;
  terminals: Array<{id: string; name: string; direction: 'input'|'output'|'inout'|'passive'}>;
  formalParameters: [];
  interfaceStatus: 'declared';
  presentation: {minimumBodySize: {width: number; height: number};
    pinPlacements: Array<{terminalId: string; side: Side; offset: number}>};
}
export interface BlockSymbol {
  id: string;
  hierarchicalBlock: true;
  pins: Array<{name: string; at: {x: number; y: number}; direction: Side}>;
  viewBox: {x: number; y: number; width: number; height: number};
  bounds: {x: number; y: number; width: number; height: number};
}

// Canvas names an external subcircuit's symbol by an FNV-1a 64 digest of the
// length-framed definition ID. Canvas does not publish this or the block layout
// yet, so tests/generic-box-canvas.test.mjs holds both to the pinned Canvas MCP.
export function externalSubcircuitSymbolId(definitionId: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(`${definitionId.length}:${definitionId}`)) {
    hash ^= BigInt(byte);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return 'external-subcircuit-symbol-' + hash.toString(16).padStart(16, '0');
}

// Pins sit one 10-unit lead outside the body, at their side offset from the centre.
const LEAD = 10;
export function blockSymbol(definition: ExternalSubcircuitDefinition): BlockSymbol {
  const {width, height} = definition.presentation.minimumBodySize;
  const pins = definition.presentation.pinPlacements.map(({terminalId, side, offset}) => {
    const name = definition.terminals.find(t => t.id === terminalId)!.name;
    const at = side === 'west' ? {x: -width / 2 - LEAD, y: offset} : side === 'east' ? {x: width / 2 + LEAD, y: offset}
      : side === 'north' ? {x: offset, y: -height / 2 - LEAD} : {x: offset, y: height / 2 + LEAD};
    return {name, at, direction: side};
  });
  const bounds = {x: -width / 2 - LEAD, y: -height / 2 - LEAD, width: width + 2 * LEAD, height: height + 2 * LEAD};
  return {id: externalSubcircuitSymbolId(definition.id), hierarchicalBlock: true, pins, viewBox: bounds, bounds};
}

function artworkSide(shapes: unknown, p: [number,number]) {
  if (!Array.isArray(shapes)) return undefined;
  const near=(a:number[],b:number[])=>Math.hypot(a[0]!-b[0]!,a[1]!-b[1]!)<1e-6;
  for (const shape of shapes) {
    if (shape?.layer!=='device' || !Array.isArray(shape.points)) continue;
    const points=shape.points as number[][];
    for (const [end,other] of [[points[0],points[1]],[points.at(-1),points.at(-2)]]) {
      if (!Array.isArray(end) || !Array.isArray(other) || !near(end,p)) continue;
      const dx=end[0]!-other[0]!,dy=end[1]!-other[1]!;
      if (Math.abs(dx)>1e-6 && Math.abs(dy)<1e-6) return dx>0?'east':'west';
      if (Math.abs(dy)>1e-6 && Math.abs(dx)<1e-6) return dy>0?'north':'south';
    }
  }
  const bodies=shapes.filter(s=>s?.layer==='device' && s.type==='rect' &&
    Array.isArray(s.bbox) && s.bbox.length===2 && s.bbox.every((p:unknown)=>Array.isArray(p) && p.length===2 && p.every(Number.isFinite)));
  bodies.sort((a,b)=>(b.bbox[1][0]-b.bbox[0][0])*(b.bbox[1][1]-b.bbox[0][1])-(a.bbox[1][0]-a.bbox[0][0])*(a.bbox[1][1]-a.bbox[0][1]));
  const b=bodies[0]?.bbox;
  if (!b) return undefined;
  return [{side:'west',d:Math.abs(p[0]-b[0][0])},{side:'east',d:Math.abs(p[0]-b[1][0])},
    {side:'south',d:Math.abs(p[1]-b[0][1])},{side:'north',d:Math.abs(p[1]-b[1][1])}].sort((a,b)=>a.d-b.d)[0]!.side;
}

// Every instance of one OA master calls the same subcircuit, so they share one declaration
// under its netlist name. Each instance still draws its own evaluated artwork or box layout.
export function createGenericBoxes(snapshot: Snapshot, mappings: Map<string,Mapping>, scale: number, unmappedInstances?: ReadonlySet<string>) {
  const definitions = new Map<string,ExternalSubcircuitDefinition>();
  const instances: Record<string,{definitionId:string; label:string; sourceArtwork:boolean; boundBox:boolean; reason:string;
    shapes:ReturnType<typeof describeShapes>; externalName:string; externalNameSource:ExternalNameSource;
    terminalOrderSource:'cdf'|'master'}> = {};
  const symbols:Record<string,BlockSymbol> = {};
  const components:Array<ReturnType<typeof boxArtwork> | NonNullable<ReturnType<typeof sourceArtwork>['component']>> = [];
  for (const inst of snapshot.instances) {
    const mapping=mappings.get(inst.id)!;
    if (mapping.symbol !== 'generic-box') continue;
    const master=snapshot.symbols.find(s=>s.id===inst.symbolId)!;
    const definitionId='box-'+digest([inst.library,inst.cell]).slice(0,20);
    const masterTerminals=[...master.terminals];
    for (const t of inst.terminals) {
      if (!masterTerminals.some(p=>p.name===t.name)) masterTerminals.push(t);
    }
    const {name, source: externalNameSource}=externalName(inst,mapping);
    const {order, source: terminalOrderSource}=boxTerminalOrder(inst,masterTerminals.map(t=>t.name),mapping.externalSimulator);
    const sourceTerminals=order.map(pin=>masterTerminals.find(t=>t.name===pin)!);
    const terminals=sourceTerminals.map((t,index)=>{
      const direction=inst.terminals.find(p=>p.name===t.name)?.direction ?? t.direction;
      return {id:'pin-'+index,name:t.name,direction: direction==='input'?'input' as const:direction==='output'?'output' as const:direction==='inputOutput'?'inout' as const:'passive' as const};
    });
    const points=sourceTerminals.map(t=>t.pins[0]?.localCenter ?? t.pins[0]?.worldCenter);
    const valid=points.filter((p):p is [number,number]=>Boolean(p));
    const minX=Math.min(...valid.map(p=>p[0])),maxX=Math.max(...valid.map(p=>p[0]));
    const minY=Math.min(...valid.map(p=>p[1])),maxY=Math.max(...valid.map(p=>p[1]));
    const groups: Record<string,Array<{index:number;order:number}>>={west:[],east:[],north:[],south:[]};
    points.forEach((p,index)=>{
      const fallback=terminals[index]!.direction==='output'?'east':'west';
      const side=(p && artworkSide(master.shapes,p)) ?? (p && valid.length>1 ? [
        {side:'west',distance:Math.abs(p[0]-minX)}, {side:'east',distance:Math.abs(p[0]-maxX)},
        {side:'north',distance:Math.abs(p[1]-maxY)}, {side:'south',distance:Math.abs(p[1]-minY)}
      ].filter(a => (a.side==='west'||a.side==='east') ? maxX>minX : maxY>minY)
        .sort((a,b)=>a.distance-b.distance || Number(b.side===fallback)-Number(a.side===fallback))[0]?.side ?? fallback : fallback);
      groups[side]!.push({index,order:p?(side==='west'||side==='east'?-p[1]:p[0]):index});
    });
    const pinPlacements=Object.entries(groups).flatMap(([side,items])=>items.sort((a,b)=>a.order-b.order).map((p,index)=>({terminalId:terminals[p.index]!.id,side:side as 'west'|'east'|'north'|'south',offset:(index-(items.length-1)/2)*40})));
    // Fixed pin pitch; source scale determines placement, not frame size.
    // Canvas widens a body to 10 units per character of the longest west plus east
    // names, plus 20; a body at least that large keeps the pins where this draws them.
    const depth=(side:string)=>Math.max(0,...groups[side]!.map(p=>terminals[p.index]!.name.length*10));
    const topBand=Math.max(groups.north!.length,groups.south!.length)*40;
    const width=Math.ceil(Math.max(100,depth('west')+depth('east')+20,topBand+20)/20)*20;
    const sideBand=Math.max(groups.west!.length,groups.east!.length)*40;
    const height=Math.ceil(Math.max(80,2*Math.max(depth('north'),depth('south'))+sideBand+20)/20)*20;
    const declared:ExternalSubcircuitDefinition={id:definitionId,name,terminals,
      formalParameters:[],interfaceStatus:'declared',presentation:{minimumBodySize:{width,height},pinPlacements}};
    const previous=definitions.get(definitionId);
    if (previous && stable([previous.name,previous.terminals])!==stable([name,terminals]))
      throw new BackendError('EXTERNAL_INTERFACE_CONFLICT',`External interface differs across instances of ${inst.library}/${inst.cell}`,
        {instanceId:inst.id, master:`${inst.library}/${inst.cell}`});
    const definition=previous ?? declared;
    definitions.set(definitionId,definition);
    // A master evaluated with another pin layout keeps its own box, bound to the shared declaration.
    const boundBox=Boolean(previous) && stable(previous!.presentation)!==stable(declared.presentation);
    const box=boundBox ? {...blockSymbol(declared), id:'virtuoso-box-'+digest([definitionId,declared.presentation]).slice(0,24)}
      : blockSymbol(definition);
    const artwork=unmappedInstances?.has(inst.id) ? sourceArtwork(master,inst,scale,definition,box) : undefined;
    const layout=artwork?.layout ?? box;
    components.push(artwork?.component ?? (boundBox ? boundBoxArtwork(definition,declared,box) : boxArtwork(definition,box)));
    symbols[layout.id]=layout;
    mapping.symbol=layout.id;
    instances[inst.id]={definitionId,label:inst.cell,sourceArtwork:Boolean(artwork?.component),
      boundBox:boundBox && !artwork?.component,
      reason:artwork?.reason ?? 'explicit-box', shapes:artwork?.shapes ?? describeShapes(master,'explicit-box'),
      externalName:name, externalNameSource, terminalOrderSource};
  }
  return {definitions:[...definitions.values()],instances,symbols,components};
}
