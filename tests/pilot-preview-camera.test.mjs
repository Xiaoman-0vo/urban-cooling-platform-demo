import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import {pilotBoxGeometry,pilotMapPoint} from '../src/pilot-map.js';
import {pilotPreviewCamera,attachPilotPreviewOverlay} from '../src/pilot-preview.js';
import {PILOT_COMPARISON_COLORS,pilotCandidateComparison} from '../src/pilot-candidate-comparison.js';
import {loadProjectCatalog,newSession} from '../server/agent-tools.mjs';
import {generatePilotCandidates} from '../server/pilot-search.mjs';

// Exercise the installed MapLibre camera and projection, without a WebGL renderer.
// Prior camera padding must not accumulate when moving between planning views.
const bundle=buildSync({stdin:{contents:"export {Camera} from './node_modules/maplibre-gl/src/ui/camera.ts';",
  resolveDir:fileURLToPath(new URL('../',import.meta.url))},bundle:true,platform:'node',format:'cjs',write:false});
const module={exports:{}};
new Function('require','module','exports',bundle.outputFiles[0].text)(createRequire(import.meta.url),module,module.exports);

test('real MapLibre camera replaces previous view padding and keeps every candidate corner inside the unobscured viewport',()=>{
  const geometry=pilotBoxGeometry([412541,3389123,412550,3389140]);
  const collection={type:'FeatureCollection',features:[{type:'Feature',geometry}]};
  for(const [width,height] of [[1280,900],[600,760],[390,844]]){
    const camera=new module.exports.Camera({maxZoom:22});camera.transform.resize(width,height);
    camera.jumpTo({center:[104.087474,30.631781],zoom:18,pitch:55,bearing:-18,
      padding:{top:170,bottom:130,left:100,right:430}});
    const frame=pilotPreviewCamera(collection,{width,height,reducedMotion:true});
    camera.fitBounds(frame.bounds,{...frame.options,essential:true});
    assert.deepEqual(camera.getPadding(),frame.options.padding);
    assert.equal(camera.getPitch(),0);assert.equal(camera.getBearing(),0);
    for(const [lng,lat] of geometry.coordinates[0]){
      const point=camera.transform.locationToScreenPoint({lng,lat}),p=frame.options.padding;
      assert.ok(point.x>=p.left-1&&point.x<=width-p.right+1,`${width}: x=${point.x}`);
      assert.ok(point.y>=p.top-1&&point.y<=height-p.bottom+1,`${height}: y=${point.y}`);
    }
    const comparison=pilotPreviewCamera(collection,{width,height,comparison:true,reducedMotion:true});
    assert.ok(comparison.options.padding.bottom>frame.options.padding.bottom);
    camera.fitBounds(comparison.bounds,{...comparison.options,essential:true});
    assert.deepEqual(camera.getPadding(),comparison.options.padding);
    for(const [lng,lat] of geometry.coordinates[0]){
      const point=camera.transform.locationToScreenPoint({lng,lat});
      assert.ok(point.y<=height-comparison.options.padding.bottom+1);
    }
  }
});

test('Chengdu comparison keeps both exclusive strips and the shared area',async()=>{
  const catalog=await loadProjectCatalog(fileURLToPath(new URL('../',import.meta.url)));
  const area=catalog.pilot.temperature_area;
  const session=newSession({site_id:catalog.scene.site_id,scenario_id:catalog.scene.scenario_id,planning_mode:'mapped_pilot'},catalog);
  session.goal={version:1,budget_rmb:40000,unit_cost_rmb_per_m2:300,assumptions:{}};
  const {batch}=generatePilotCandidates(session,area,{minimum_area_m2:102,expected_area_sha256:area.sha256});
  const before=structuredClone(batch);
  const {summary}=pilotCandidateComparison(batch,0,1);
  assert.deepEqual(summary,{
    first:{number:1,area:102,exclusiveArea:6,cost:30600,priorityArea:null},
    second:{number:2,area:128,exclusiveArea:32,cost:38400,priorityArea:null},
    overlapArea:96,
  });
  assert.deepEqual(batch,before);
});

test('comparison polygons cover every candidate cell once for overlapping, nested, and touching areas',()=>{
  const first=[0,0,4,4],area=[0,0,8,8];
  const contains=([left,bottom,right,top],x,y)=>x>=left&&x<right&&y>=bottom&&y<top;
  for(const second of [[2,2,6,6],[1,1,3,3],[4,1,7,4],[5,5,7,7]]){
    const batch={scope:{area_bounds:area,priority:{areas:[{}]}},candidates:[
      {id:'first',bounds_utm:first,cost_rmb:120,priority_overlap_m2:3},
      {id:'second',bounds_utm:second,cost_rmb:200,priority_overlap_m2:1},
    ]};
    const {features,summary}=pilotCandidateComparison(batch,0,1);
    assert.equal(summary.second.priorityArea-summary.first.priorityArea,-2);
    const rectangles=features.map(({geometry,properties})=>{
      const points=geometry.coordinates[0].map(pilotMapPoint);
      const [left,bottom]=points[0],[right,top]=points[2];
      return {bounds:[left,bottom,right,top],kind:properties.pilot_display};
    });
    for(let x=0;x<8;x++)for(let y=0;y<8;y++){
      const inFirst=contains(first,x,y),inSecond=contains(second,x,y);
      const expected=inFirst&&inSecond?['comparison_overlap']:inFirst?['comparison_first']:inSecond?['comparison_second']:[];
      assert.deepEqual(rectangles.filter(r=>contains(r.bounds,x,y)).map(r=>r.kind),expected);
    }
    assert.equal(pilotCandidateComparison(batch,0,0),null);
  }
});

test('selection outlines render before any WebGL source is ready, follow navigation and disappear on cleanup',()=>{
  class Element {
    constructor(tag,doc){this.tag=tag;this.ownerDocument=doc;this.style={};this.attributes={};this.children=[];}
    setAttribute(key,value){this.attributes[key]=value;}
    appendChild(child){child.parent=this;this.children.push(child);}
    remove(){this.parent.children=this.parent.children.filter(child=>child!==this);}
  }
  const doc={createElementNS:(_ns,tag)=>new Element(tag,doc)},host=new Element('div',doc),listeners=new Map();let offset=0;
  const map={getContainer:()=>host,project:([x,y])=>({x:x*10+offset,y:y*10}),
    on:(name,handler)=>listeners.set(name,handler),off:(name,handler)=>{assert.equal(listeners.get(name),handler);listeners.delete(name);}};
  const feature={type:'Feature',properties:{pilot_display:'temperature_selection'},geometry:{type:'Polygon',coordinates:[[[1,1],[2,1],[2,3],[1,1]]]}};
  const collection={type:'FeatureCollection',features:[feature]},before=JSON.stringify(collection);
  const cleanup=attachPilotPreviewOverlay(map,collection),svg=host.children[0],path=svg.children[1];
  assert.equal(svg.style.pointerEvents,'none');assert.match(svg.attributes['aria-label'],/非温度场/);
  assert.equal(path.attributes.d,'M10.00,10.00 L20.00,10.00 L20.00,30.00 L10.00,10.00 Z');
  offset=20;listeners.get('move')();assert.match(path.attributes.d,/^M30.00,10.00/);
  listeners.get('resize')();assert.equal(JSON.stringify(collection),before);
  cleanup();assert.equal(host.children.length,0);assert.equal(listeners.size,0);

  const comparison={...feature,properties:{pilot_display:'comparison_overlap'}};
  const cleanComparison=attachPilotPreviewOverlay(map,{type:'FeatureCollection',features:[comparison]});
  const comparisonSvg=host.children[0];
  assert.match(comparisonSvg.attributes['aria-label'],/重叠区域/);
  assert.equal(comparisonSvg.children[1].attributes.fill,PILOT_COMPARISON_COLORS.comparison_overlap);
  assert.equal(comparisonSvg.children[1].attributes.stroke,'none');
  cleanComparison();
});
