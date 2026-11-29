import assert from "node:assert/strict";
import test from "node:test";
import {drawNativeGeometry,projectPoint} from "../dist/packages/virtuoso-import/adapter/native-geometry.js";

test("a label belonging to an OA path follows the nearest segment across edits", () => {
  const points = [[0,0],[1,0],[1,5]];
  const wireGeometry = ["first","last"].map((route,i) => ({
    route, shape:"path", leg:i, oa:points.slice(i,i+2), from:"j"+i, to:"j"+(i+1), names:["SIG"],
  }));
  const vertices = new Map(points.map((v,i) => ["j"+i,projectPoint(v,100)]));
  const cell = {
    instances:[], annotations:[], drafting:{objects:[]}, junctions:[...vertices].map(([id,coordinate])=>({id,coordinate})),
    routes:wireGeometry.map(w=>({id:w.route,start:{junction:w.from},legs:[{id:w.route+"-leg",junction:w.to}]})),
  };
  const geometry = {pins:[],ports:[],wires:[],labels:[],omitted:[]};
  drawNativeGeometry({
    source:{shapes:[{id:"label",type:"label",attachedWireId:"path",position:[1.1,3],text:"SIG"}]},
    scale:100, physicalPorts:new Set(), pinSources:[], wireGeometry,
    netByName:new Map([["SIG",{id:"net"}]]), geometry,
  },cell,vertices,new Map());
  const report=geometry.labels.find(label=>label.sourceShape==="label");
  assert.equal(cell.annotations.find(a=>a.id===report.annotationId).anchor.routeId,"last");
});
