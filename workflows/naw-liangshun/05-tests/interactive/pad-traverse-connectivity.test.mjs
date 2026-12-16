import test from 'node:test';
import assert from 'node:assert/strict';
import {netConnectivity} from '../../02-pcb-generator/assets/runtime/interactive/geometry.mjs';

function fixture(angle=0){
 const pad={padNumber:'7',net:'BUS_RETURN',x:320.04,y:240.03,w:30,h:50,shape:'RECT',rotationDeg:angle,layerId:2};
 return {components:[{ref:'IC72',pads:[pad]},{ref:'TP63',pads:[{...pad,padNumber:'2',x:320,y:400}]}],
  lines:[{id:'merged',net:'BUS_RETURN',layerId:2,x1:320,y1:170,x2:320,y2:400,widthMil:8}],vias:[]};
}

for(const angle of [0,90,37,270])test('merged segment crosses offset pad copper at rotation '+angle,()=>{
 const board=fixture(angle);assert.equal(netConnectivity(board,'BUS_RETURN',{tol:.0002}).connected,true);
 board.lines[0].layerId=1;assert.equal(netConnectivity(board,'BUS_RETURN',{tol:.0002}).connected,false);
});

test('a segment beside copper stays disconnected even inside a rotated bounding box',()=>{
 const board=fixture(45);
 board.components[0].pads[0].polygonPoints=[[300,240],[320,220],[340,240],[320,260]];
 Object.assign(board.lines[0],{x1:338,y1:222,x2:400,y2:222});
 assert.equal(netConnectivity(board,'BUS_RETURN',{tol:.0002}).connected,false);
});

test('a missing copper polygon cannot acquire a connection through a center-only fallback',()=>{
 const board=fixture();Object.assign(board.components[0].pads[0],{x:undefined,y:undefined});
 assert.equal(netConnectivity(board,'BUS_RETURN',{tol:.0002}).connected,false);
});
