import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const read=path=>readFileSync(new URL(`../src/${path}`,import.meta.url),'utf8');
const agentCss=read('agent.css'),lightCss=read('agent-light-theme.css'),workbenchCss=read('planning-workbench.css');
// 只在工作台之外渲染（启动按钮、地图预览、微博/小红书采集面板、未使用的旧类），
// 或浅色外观由 ui-refresh.css / agent-light-theme.css 手调规则提供的选择器。
const NOT_IN_WORKBENCH=['.agent-launcher','.pilot-map-preview','.agent-quick-actions','.agent-weibo-','.agent-collection-',
  '.agent-service-note','.candidate-reading-guide','.agent-panel','.agent-primary','.agent-locate','.agent-report-link','.agent-composer form>button'];
// 被 ui-refresh.css 提示样式（:not(#_)）接管、颜色不生效的规则。
const OVERRIDDEN=['.planning-workbench .planning-model-boundary'];
const WORST_LIGHT_SURFACE=[0xe8,0xef,0xeb];
// 深色 AI 助手面板里最浅的底色（卡片、空间搜索区块）；落图试点组件在两种面板中共用。
const LIGHTEST_DARK_SURFACE=[0x17,0x36,0x3d];

function splitTop(selector){
  const parts=[];let depth=0,current='';
  for(const ch of selector){
    if(ch==='(')depth++;
    if(ch===')')depth--;
    if(ch===','&&depth===0){parts.push(current.trim());current='';}else current+=ch;
  }
  parts.push(current.trim());
  return parts.filter(Boolean);
}
function rules(css){
  return [...css.replace(/\/\*[\s\S]*?\*\//g,'').matchAll(/([^{}@]+)\{([^{}]*)\}/g)]
    .map(([,selector,body])=>({selectors:splitTop(selector.replace(/\s+/g,' ').trim()),body}));
}
function value(body,property){
  return body.match(new RegExp(`(?:^|;)\\s*${property}\\s*:([^;]*)`))?.[1]?.trim();
}
function hex(text){
  const raw=text?.match(/#([0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3})\b/i)?.[1];
  if(!raw)return null;
  const full=raw.length===3?[...raw].map(c=>c+c).join(''):raw;
  return {rgb:[0,2,4].map(i=>parseInt(full.slice(i,i+2),16)),alpha:full.length===8?parseInt(full.slice(6),16)/255:1};
}
function luminance([r,g,b]){
  const channel=c=>{c/=255;return c<=0.04045?c/12.92:((c+0.055)/1.055)**2.4;};
  return 0.2126*channel(r)+0.7152*channel(g)+0.0722*channel(b);
}
function contrast(a,b){
  const [high,low]=[luminance(a),luminance(b)].sort((x,y)=>y-x);
  return (high+0.05)/(low+0.05);
}
const background=body=>value(body,'background-color')??value(body,'background');
const scopeKey=selector=>selector.replace(/^:where\(\.planning-workbench\)\s*/,'').replace(/^\.planning-workbench\s+/,'').replace(/\s*>\s*/g,'>');

test('planning workbench loads agent.css, its light counterparts, then the hand-tuned workbench styles',()=>{
  const panel=read('AgentPanel.jsx');
  const order=['./agent.css','./agent-light-theme.css','./planning-workbench.css'].map(path=>panel.indexOf(`import '${path}';`));
  assert.ok(order.every(index=>index>=0),'AgentPanel.jsx imports all three stylesheets');
  assert.deepEqual([...order].sort((a,b)=>a-b),order,'the light counterparts load between agent.css and planning-workbench.css');
});

test('every dark agent panel colour has a light counterpart inside the planning workbench',()=>{
  const counterparts=new Map();
  for(const {selectors,body} of [...rules(lightCss),...rules(workbenchCss)]){
    for(const selector of selectors){
      if(!/^(:where\(\.planning-workbench\)|\.planning-workbench)\s/.test(selector))continue;
      const groups=counterparts.get(scopeKey(selector))??new Set();
      if(value(body,'color'))groups.add('color');
      if(background(body))groups.add('background');
      counterparts.set(scopeKey(selector),groups);
    }
  }
  const missing=[];
  for(const {selectors,body} of rules(agentCss)){
    const text=hex(value(body,'color')),fill=hex(background(body));
    const needs=[text&&luminance(text.rgb)>0.35&&'color',fill&&luminance(fill.rgb)<0.05&&'background'].filter(Boolean);
    if(!needs.length)continue;
    for(const selector of selectors){
      if(NOT_IN_WORKBENCH.some(prefix=>selector.includes(prefix)))continue;
      const key=selector.replace(/\s*>\s*/g,'>');
      for(const group of needs)if(!counterparts.get(key)?.has(group))missing.push(`${selector} (${group})`);
    }
  }
  assert.deepEqual(missing,[],'add these to src/agent-light-theme.css so they stay readable in the light planning workbench');
});

test('workbench text keeps at least 4.5:1 contrast, in the light workbench and in the dark panel it shares components with',()=>{
  const scopedColour=new Set();
  for(const {selectors,body} of [...rules(lightCss),...rules(workbenchCss)]){
    if(!value(body,'color'))continue;
    for(const selector of selectors)if(/^(:where\(\.planning-workbench\)|\.planning-workbench)\s/.test(selector))scopedColour.add(scopeKey(selector));
  }
  const failures=[];
  for(const [file,css] of [['agent-light-theme.css',lightCss],['planning-workbench.css',workbenchCss]]){
    for(const {selectors,body} of rules(css)){
      const text=hex(value(body,'color'));
      if(!text||selectors.every(selector=>OVERRIDDEN.includes(selector)))continue;
      // 未加 .planning-workbench 前缀、用浅色文字、且在工作台中另有浅色覆盖的规则，是深色面板的默认值。
      const darkPanelDefault=luminance(text.rgb)>0.18&&selectors.every(selector=>!selector.includes('planning-workbench')&&scopedColour.has(scopeKey(selector)));
      const fill=hex(background(body));
      const surfaces=fill&&fill.alpha>0.9?(luminance(fill.rgb)<0.2?[fill.rgb]:[fill.rgb,WORST_LIGHT_SURFACE])
        :[darkPanelDefault?LIGHTEST_DARK_SURFACE:WORST_LIGHT_SURFACE];
      const ratio=Math.min(...surfaces.map(surface=>contrast(text.rgb,surface)));
      if(ratio<4.5)failures.push(`${file}: ${selectors.join(',')} ${ratio.toFixed(2)}:1`);
    }
  }
  assert.deepEqual(failures,[]);
});

test('keyboard focus stays visible on the light workbench',()=>{
  const focus=rules(lightCss).find(({selectors})=>selectors.some(selector=>selector.startsWith('.planning-workbench.agent-panel')&&selector.includes(':focus-visible')));
  assert.ok(focus,'the workbench overrides the light-green focus ring from agent.css');
  const ring=hex(value(focus.body,'outline-color'));
  for(const surface of [[0xff,0xff,0xff],[0xf7,0xf9,0xf8],WORST_LIGHT_SURFACE])assert.ok(contrast(ring.rgb,surface)>=3,'focus ring needs 3:1 against light surfaces');
});
