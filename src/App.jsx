import React, {lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {ArrowRight, ArrowLeft, ArrowClockwise, ArrowsOut, Buildings, CaretDown, ChatCircleDots, CheckCircle, SlidersHorizontal, Compass, DownloadSimple, FileArrowUp, FloppyDisk, FolderOpen, GearSix, Info, Leaf, ListBullets, MapPin, Minus, MoonStars, Pause, Play, Plus, Sparkle, Stack, Thermometer, UsersThree, WarningCircle, X} from '@phosphor-icons/react';
import MapCanvas from './MapCanvas.jsx';
import {pilotPreviewCamera} from './pilot-preview.js';
import PilotComparisonSummary from './PilotComparisonSummary.jsx';
import AgentPanel from './AgentPanel.jsx';
import PlanningWorkflow from './PlanningWorkflow.jsx';
import {requireStudyLocation, validateStudyBoundary} from './regional-navigation.js';
import ConditionalScenarios from './ConditionalScenarios.jsx';
import {verifyConditionalSources} from './conditional-source-state.js';
import {createConditionalDraft,editConditionalDraft,validateConditionalDrafts} from './conditional-drafts.js';
import ResearchEvidence from './ResearchEvidence.jsx';
import HeatPerceptionPanel from './HeatPerceptionPanel.jsx';
import ObservedLstPanel, {ObservedLstLegend, ObservedLstSiteFact} from './ObservedLstPanel.jsx';
import {DEFAULT_LST_SCREEN, OBSERVED_LST_FILE, loadObservedLst, observedLstCollections} from './observed-lst.js';
import {POPULATION_FILE, loadPopulation, populationCollection, screenGrid, withPopulation} from './population.js';
import PreparationEvidence from './PreparationEvidence.jsx';
import SupplementEvidence from './SupplementEvidence.jsx';
import SourcePreparationEvidence from './SourcePreparationEvidence.jsx';
import GeometrySourceEvidence, {GEOMETRY_GROUP_NAMES, EMPTY_GEOMETRY_REVIEW, geometryReviewCollectionsFor, geometryLocationFor} from './GeometrySourceEvidence.jsx';
import {validateGeometrySourceRegistrations,verifyGeometrySourceRegistrations} from './source-geometry-state.js';
import {verifySupplementRegistrations} from './supplement-state.js';
import {validateSourcePreparationRegistrations,verifySourcePreparationRegistrations} from './source-preparation-state.js';
import {readSavedProjectText,saveProjectText} from './project-storage.js';
import {parseStrictPreparationJson} from './preparation-state.js';
import {validateResearchRegistration} from './research-state.js';
import {verifyPreparationRegistration} from './preparation-state.js';
import {PROJECT_MAX_FILE_BYTES, EMPTY_COLLECTION, STORAGE_KEY, boundsOf, createProject, deepCopy, digest, makeArchive, parseArchive, parseProjectJson, scopesFor, validateCollection, validateProject} from './project.js';

const FORMAT = new Intl.NumberFormat('zh-CN',{maximumFractionDigits:2});
const CityOverview = lazy(() => import('./overview/CityOverview.jsx'));
const dataUrl = name => `${import.meta.env.BASE_URL}data/${name}`;
const countText = value => value == null ? '未记录' : FORMAT.format(value);
const showValue = value => value === null ? '未计算 / 空值' : value === '' ? '缺失 / 空值' : value === undefined ? '不适用' : typeof value === 'object' ? JSON.stringify(value) : String(value);
const LAYER_NAMES = {core:'100米研究核心',macro_context300:'300米宏观邻域',context:'500米微观准备窗',buildings:'来源建筑',building_parts:'工作体块',vegetation:'核心植被裁片',class_surface:'周边地表分类',overlap_review:'投影重叠待核',hard_review:'硬质空间待核',receptors:'候选观测点',roads:'两期道路源线',residence_candidates:'住宅标签候选',user_import:'用户导入资料'};
const RESIDENCE_SOURCE_PATH = '共享接口/公平性输入准备/共同试点住宅源对象_展示准备.geojson';
const layerSubset = layers => Object.fromEntries(Object.entries(layers || {}).filter(([,layer])=>layer?.type==='FeatureCollection'));
const tableRows = (scene,key) => scene?.tables?.[key]?.rows || [];
const DEFAULT_VISIBLE = {bounds:true,buildings:true,vegetation:true,roads:true,receptors:false,regional:false,greenFx:true,residenceCandidates:true,observedLst:true};
const SOURCE_GROUP_NAMES = {'micro-source-overlay':'核心来源覆盖','weather-cross-format':'天气表示候选','road-source-connectivity':'2021道路来源参考'};
// Site data drawers grouped for the tab bar inside the drawer (replaces the old bottom toolbar).
const DRAWER_GROUPS = [
  {label:'概况',items:[['overview','资料概况'],['missing','待补输入'],['capabilities','分析条件']]},
  {label:'来源',items:[['versions','来源与版本'],['source-preparations','来源准备'],['geometry-sources','来源几何']]},
  {label:'结果',items:[['supplements','成果资料'],['metrics','已有指标']]},
];
const DATA_DRAWERS = new Set(DRAWER_GROUPS.flatMap(group=>group.items.map(([key])=>key)));
const SITE_SUBPAGES = new Set(['object','preparation','research']);
const NEED_SITE = '先在地图上选择场地，或点“浏览真实工程样例”';
// Visible hover/focus label that matches the accessible name.
const tip = label => ({'aria-label':label,'data-tip':label});
function DrawerTabs({active,onChange}) {
  const current=DRAWER_GROUPS.find(group=>group.items.some(([key])=>key===active));
  return <div className="drawer-tabs">
    <div className="drawer-groups" aria-label="场地资料分组">{DRAWER_GROUPS.map(group=><button key={group.label} type="button" aria-pressed={group===current} className={group===current?'active':''} onClick={()=>onChange(group.items[0][0])}>{group.label}</button>)}</div>
    {current&&<div className="drawer-items" aria-label={`${current.label}资料`}>{current.items.map(([key,label])=><button key={key} type="button" aria-pressed={key===active} className={key===active?'active':''} onClick={()=>onChange(key)}>{label}</button>)}</div>}
  </div>;
}
function useDismiss(open,setOpen,ref) {
  useEffect(()=>{
    if(!open)return undefined;
    const outside=event=>{if(!ref.current?.contains(event.target))setOpen(false);};
    const escape=event=>{if(event.key==='Escape')setOpen(false);};
    document.addEventListener('mousedown',outside);document.addEventListener('keydown',escape);
    return ()=>{document.removeEventListener('mousedown',outside);document.removeEventListener('keydown',escape);};
  },[open,setOpen,ref]);
}
const EMPTY_SOURCE_REVIEW = {source_cells:EMPTY_COLLECTION,source_partition_roads:EMPTY_COLLECTION,source_nodes:EMPTY_COLLECTION,source_segments:EMPTY_COLLECTION,source_receptors:EMPTY_COLLECTION};
function sourceDisplay(collection,group,kind) {
  if(!collection) return EMPTY_COLLECTION;
  return {...collection,features:collection.features.map(feature=>{
    const p=feature.properties || {};
    const key=kind==='cells'?p.cell_id:kind==='roads'?`${p.source_key}|${p.cell_id}`:kind==='nodes'?p.node_key:kind==='segments'?p.segment_key:p.receptor_key;
    return {...feature,properties:{...p,__source_group:group,__source_kind:kind,__source_key:key}};
  })};
}

// These entries come only from completed byte/CRC/table/semantic verification.
// A weak identity cache avoids a second 32,400-direction decode at adoption;
// equal IDs or declared hashes alone never establish a cache hit.
const verifiedGeometryViews = new WeakMap();
function freezeGeometrySnapshot(value) {
  if(value && typeof value==='object' && !Object.isFrozen(value)) {
    for(const child of Object.values(value))freezeGeometrySnapshot(child);
    Object.freeze(value);
  }
  return value;
}
const EMPTY_DEFERRED_EVIDENCE = Object.freeze({currentSupplementRegistrations:[],currentSourcePreparationRegistrations:[],currentSourcePreparationViews:{},
  currentGeometrySourceRegistrations:[],currentGeometrySourceViews:{},currentConditionalRegistrations:[]});
const DEFERRED_EVIDENCE_DRAWERS = new Set(['overview','versions','capabilities','supplements','source-preparations','geometry-sources','conditional-scenarios']);

// These four registries are about 8 MB compressed, most of the first page load. The region map does not
// use them, so they are fetched and verified when a data drawer first opens. Each keeps its own error.
export async function loadDeferredEvidence(fetchText) {
  const read=async(name,missing)=>{const response=await fetchText(name);if(!response.ok)throw new Error(missing);return parseStrictPreparationJson(await response.text());};
  const [supplement,sourcePreparation,geometrySource,conditional]=await Promise.all([
    (async()=>{const registrations=await read('supplement-state.json','五组成果资料尚未接入。');await verifySupplementRegistrations(registrations);return {registrations};})(),
    (async()=>{
      const registrations=await read('source-preparation-state.json','三组来源准备资料尚未接入。');
      validateSourcePreparationRegistrations(registrations);
      return {registrations,views:await verifySourcePreparationRegistrations(registrations)};
    })(),
    (async()=>{
      const registrations=await read('source-geometry-state.json','来源几何与对象资料尚未接入。');
      validateGeometrySourceRegistrations(registrations);
      const views=await verifyGeometrySourceRegistrations(registrations);
      return {registrations:retainVerifiedGeometryViews(views),views};
    })(),
    (async()=>{const registrations=await read('conditional-source-state.json','26件条件来源尚未接入。');await verifyConditionalSources(registrations);return {registrations};})(),
  ].map(task=>task.then(value=>({value,error:''}),error=>({value:null,error:error.message}))));
  return {
    evidence:{
      currentSupplementRegistrations:supplement.value?.registrations||[],
      currentSourcePreparationRegistrations:sourcePreparation.value?.registrations||[],currentSourcePreparationViews:sourcePreparation.value?.views||{},
      currentGeometrySourceRegistrations:geometrySource.value?.registrations||[],currentGeometrySourceViews:geometrySource.value?.views||{},
      currentConditionalRegistrations:conditional.value?.registrations||[],
    },
    errors:{supplement:supplement.error,sourcePreparation:sourcePreparation.error,geometrySource:geometrySource.error,conditional:conditional.error},
  };
}

export function retainVerifiedGeometryViews(views) {
  const registrations=Object.values(views).map(view=>{
    freezeGeometrySnapshot(view.registration);
    verifiedGeometryViews.set(view.registration,view);
    return view.registration;
  });
  return Object.freeze(registrations);
}
export async function geometryViewsForAdoption(registrations,verify=verifyGeometrySourceRegistrations) {
  const seen=new Set(),views={};
  for(const registration of registrations) {
    if(seen.has(registration.group_id))throw new Error('来源几何登记的组身份重复，未改变当前工程。');
    seen.add(registration.group_id);
    const view=verifiedGeometryViews.get(registration);
    if(!view || !Object.isFrozen(registration)) {
      // Foreign/restored or changed objects undergo the complete verification,
      // including joint group aliases. No partial proof is promoted to a pass.
      const checked=await verify(registrations);
      retainVerifiedGeometryViews(checked);
      return checked;
    }
    views[registration.group_id]=view;
  }
  return views;
}

export function App({account,modelRevision,accountControl,onModelSettings}={}) {
  const accountId=account?.id;
  const [cityOverviewOpen,setCityOverviewOpen] = useState(() => new URLSearchParams(window.location.search).get('view') === 'overview');
  const [data,setData] = useState(null);
  const [bootError,setBootError] = useState('');
  const [stage,setStage] = useState('region');
  const [region,setRegion] = useState('成都');
  const [center,setCenter] = useState([104.0874739045911,30.63178077683709]);
  const [location,setLocation] = useState('');
  const [siteScene,setSiteScene] = useState(null);
  const [siteLayers,setSiteLayers] = useState({});
  const [imports,setImports] = useState([]);
  const [researchRegistrations,setResearchRegistrations] = useState([]);
  const [researchError,setResearchError] = useState('');
  const [preparationRegistrations,setPreparationRegistrations] = useState([]);
  const [preparationViews,setPreparationViews] = useState({});
  const [preparationError,setPreparationError] = useState('');
  const [supplementRegistrations,setSupplementRegistrations]=useState([]);
  const [supplementViews,setSupplementViews]=useState({});
  const [supplementError,setSupplementError]=useState('');
  const [supplementsFieldPresent,setSupplementsFieldPresent]=useState(true);
  const [sourcePreparationRegistrations,setSourcePreparationRegistrations]=useState([]);
  const [sourcePreparationViews,setSourcePreparationViews]=useState({});
  const [sourcePreparationError,setSourcePreparationError]=useState('');
  const [sourcePreparationsFieldPresent,setSourcePreparationsFieldPresent]=useState(false);
  const [sourceReviewGroup,setSourceReviewGroup]=useState('');
  const [sourceSelectedRef,setSourceSelectedRef]=useState(null);
  const [geometrySourceRegistrations,setGeometrySourceRegistrations]=useState([]);
  const [geometrySourceViews,setGeometrySourceViews]=useState({});
  const [geometrySourceError,setGeometrySourceError]=useState('');
  const [geometrySourcesFieldPresent,setGeometrySourcesFieldPresent]=useState(false);
  const [geometryReviewGroup,setGeometryReviewGroup]=useState('');
  const [geometrySelectedRef,setGeometrySelectedRef]=useState(null);
  const [geometryReviewOptions,setGeometryReviewOptions]=useState({samplingN:'2880',directionIndex:'0',windowScope:'inside'});
  const [conditionalRegistrations,setConditionalRegistrations]=useState([]);
  const [conditionalViews,setConditionalViews]=useState({});
  const [conditionalDrafts,setConditionalDrafts]=useState([]);
  const [conditionalSourcesPresent,setConditionalSourcesPresent]=useState(false);
  const [conditionalDraftsPresent,setConditionalDraftsPresent]=useState(false);
  const [conditionalMode,setConditionalMode]=useState('uniform_open_walkable_surface');
  const [conditionalError,setConditionalError]=useState('');
  const exportSnapshotRef=useRef(null);
  const [preview,setPreview] = useState(false);
  const [drawer,setDrawer] = useState('');
  const [agentOpen,setAgentOpen] = useState(false);
  const [planningWorkspace,setPlanningWorkspace] = useState(false);
  const [workflowOpen,setWorkflowOpen]=useState(()=>{const view=new URLSearchParams(window.location.search).get('view');return view==='workflow'||Boolean(accountId)&&view!=='overview';});
  const [workflowView,setWorkflowView]=useState('path');
  const [agentNavigation,setAgentNavigation]=useState(null);
  const workflowRequest=useRef(0);
  const [pilotPreview,setPilotPreview] = useState(null);
  useEffect(()=>{
    if(agentOpen||workflowOpen)setPilotPreview(current=>current?.details?.comparison?null:current);
  },[agentOpen,workflowOpen]);
  const [pilotPointHandler,setPilotPointHandler] = useState(null);
  const editPilotMap=useCallback(handler=>setPilotPointHandler(()=>handler),[]);
  const [selected,setSelected] = useState(null);
  const [visible,setVisible] = useState(DEFAULT_VISIBLE);
  const [offline,setOffline] = useState(false);
  const [orbit,setOrbit] = useState(false);
  const [notice,setNotice] = useState(null);
  const [saved,setSaved] = useState(false);
  const [saveState,setSaveState] = useState('本地首版');
  const [fileMenuOpen,setFileMenuOpen] = useState(false);
  const fileMenuRef = useRef(null);
  useDismiss(fileMenuOpen,setFileMenuOpen,fileMenuRef);
  const [mapOptionsOpen,setMapOptionsOpen] = useState(false);
  const mapOptionsRef = useRef(null);
  useDismiss(mapOptionsOpen,setMapOptionsOpen,mapOptionsRef);
  const [legendOpen,setLegendOpen] = useState(false);
  const legendRef = useRef(null);
  useDismiss(legendOpen,setLegendOpen,legendRef);
  const [dirty,setDirty] = useState(false);
  const [modal,setModal] = useState(false);
  const [importRole,setImportRole] = useState('buildings');
  const [declaredCrs,setDeclaredCrs] = useState(false);
  const [loadingFile,setLoadingFile] = useState(false);
  const [observedLst,setObservedLst] = useState(null);
  const [observedLstError,setObservedLstError] = useState('');
  const [lstScreen,setLstScreen] = useState(()=>({...DEFAULT_LST_SCREEN,minPopulation:''}));
  const [population,setPopulation] = useState(null);
  const [populationError,setPopulationError] = useState('');
  // Which grid theme the region map shows: observed temperature or modelled residents.
  const [gridTheme,setGridTheme] = useState('lst');
  const [evidenceStatus,setEvidenceStatus] = useState('idle');
  const mountedRef = useRef(false);
  useEffect(()=>{mountedRef.current=true;return ()=>{mountedRef.current=false;};},[]);
  const [lastExport,setLastExport] = useState(null);
  useEffect(()=>()=>{if(lastExport?.downloadUrl)URL.revokeObjectURL(lastExport.downloadUrl);},[lastExport?.downloadUrl]);
  const mapRef = useRef(null);
  const previewSiteId=siteScene?.site_id,previewScenarioId=siteScene?.scenario_id;
  const showPilotPreview=useCallback((collection,point,zoom=18.7,details={})=>{
    setPilotPreview(collection?{siteId:previewSiteId,scenarioId:previewScenarioId,collection,focused:Boolean(point),details}:null);
    if(point){
      setOrbit(false);setAgentOpen(false);setWorkflowOpen(false);setDrawer('');
      const camera=pilotPreviewCamera(collection,{width:window.innerWidth,height:window.innerHeight,comparison:Boolean(details.comparison),
        reducedMotion:window.matchMedia('(prefers-reduced-motion:reduce)').matches});
      if(camera)mapRef.current?.fitBounds(camera.bounds,camera.options);
      else mapRef.current?.flyTo({center:point,zoom,pitch:0,duration:800});
    }
  },[previewSiteId,previewScenarioId]);
  const restoringRef = useRef(false);
  const preparationScopeRef = useRef(null);
  const projectStateRef = useRef(null);
  const uploadRef = useRef(null);
  const reopenRef = useRef(null);
  const noticeTimer = useRef(null);

  const notify = (text,error=false) => {
    clearTimeout(noticeTimer.current);
    setNotice({text,error});
    noticeTimer.current=setTimeout(()=>setNotice(null),8000);
  };

  useEffect(()=>{
    let active=true;
    async function load() {
      try {
        const files=['manifest.json','scene.json','macro_nodes.geojson','regional_green_points.geojson','regional_roads_2021.geojson',
          'regional_map_context.json','study_selection_boundary.geojson','sichuan_boundary.geojson','sichuan_rivers.geojson','sichuan_places.geojson',
          'chengdu_green_context.json','chengdu_navigation_boundary.geojson','chengdu_city_green_points.geojson','chengdu_urban_green_points.geojson','chengdu_city_effects.geojson'];
        const texts = await Promise.all(files.map(async name=>{
          const r=await fetch(dataUrl(name));
          if (!r.ok) throw new Error(`展示资料${name}尚未准备完成。`);
          return r.text();
        }));
        const [sourcePackage,scene,nodes,greenPoints,regionalRoads,navigationContext,studyBoundary,provinceBoundary,provinceRivers,provincePlaces,cityContext,cityBoundary,cityGreenPoints,urbanGreenPoints,cityEffects]=texts.map(text=>JSON.parse(text));
        for(const name of [...files.slice(6,10),...files.slice(11)]) {
          const asset=[...navigationContext.assets,...cityContext.assets].find(item=>item.file===name);
          if(!asset || await digest(new TextEncoder().encode(texts[files.indexOf(name)]))!==asset.sha256) throw new Error('区域导航与可选研究范围的来源核对未通过。');
        }
        [studyBoundary,provinceBoundary,provinceRivers,provincePlaces,cityBoundary,cityGreenPoints,urbanGreenPoints,cityEffects].forEach(validateCollection);
        validateStudyBoundary(studyBoundary);
        let currentResearchRegistration = null;
        let registrationError = '';
        try {
          const response = await fetch(dataUrl('research-state.json'));
          if (!response.ok) throw new Error('本轮科研登记文件尚未接入。');
          currentResearchRegistration = validateResearchRegistration(await response.json());
        } catch (error) { registrationError = error.message; }
        let currentPreparationRegistration = null;
        let currentPreparationView = null;
        let preparationLoadError = '';
        try {
          const response = await fetch(dataUrl('preparation-state.json'));
          if (!response.ok) throw new Error('试点准备资料尚未接入。');
          currentPreparationRegistration = await response.json();
          currentPreparationView = await verifyPreparationRegistration(currentPreparationRegistration);
        } catch (error) { preparationLoadError = error.message; currentPreparationRegistration = null; }
        if (!active) return;
        setData({...EMPTY_DEFERRED_EVIDENCE,sourcePackage,scene,nodes,greenPoints,regionalRoads,navigationContext,studyBoundary,provinceBoundary,provinceRivers,provincePlaces,cityContext,cityBoundary,cityGreenPoints,urbanGreenPoints,cityEffects,currentResearchRegistration,currentPreparationRegistration,currentPreparationView});
        setResearchRegistrations(currentResearchRegistration ? [deepCopy(currentResearchRegistration)] : []);
        setResearchError(registrationError);
        setPreparationError(preparationLoadError);
        setSiteScene(scene);
        setSiteLayers(layerSubset(scene.layers));
        const savedProject=await readSavedProjectText(accountId);
        if(active)setSaved(Boolean(savedProject));
      } catch(error) { if(active) setBootError(error.message); }
    }
    load();
    return ()=>{active=false;clearTimeout(noticeTimer.current);};
  },[accountId]);

  // Observed surface temperature is optional: a failed check hides only this layer.
  const gridNodes=data?.nodes;
  useEffect(()=>{
    if(!gridNodes)return undefined;
    let active=true;
    loadObservedLst(dataUrl(OBSERVED_LST_FILE),gridNodes,{digest})
      .then(value=>{if(active){setObservedLst(value);setObservedLstError('');}})
      .catch(error=>{if(active){setObservedLst(null);setObservedLstError(error.message);}});
    return ()=>{active=false;};
  },[gridNodes]);
  // Modelled residents are optional as well and load on their own: a failed
  // check hides only the population theme.
  useEffect(()=>{
    if(!gridNodes)return undefined;
    let active=true;
    loadPopulation(dataUrl(POPULATION_FILE),gridNodes,{digest})
      .then(value=>{if(active){setPopulation(value);setPopulationError('');}})
      .catch(error=>{if(active){setPopulation(null);setPopulationError(error.message);}});
    return ()=>{active=false;};
  },[gridNodes]);
  const lstCollections=useMemo(()=>observedLstCollections(observedLst,gridNodes),[observedLst,gridNodes]);
  const lstCells=useMemo(()=>withPopulation(lstCollections.cells,population),[lstCollections,population]);
  const populationCells=useMemo(()=>populationCollection(population,gridNodes,observedLst),[population,gridNodes,observedLst]);
  const lstFeatureById=useMemo(()=>new Map(lstCells.features.map(feature=>[feature.properties.grid_id,feature])),[lstCells]);
  const lstScreenResult=useMemo(()=>screenGrid(observedLst,population,lstScreen),[observedLst,population,lstScreen]);
  const observedLstLayers=useMemo(()=>({cells:lstCells,gaps:lstCollections.gaps,population:populationCells,theme:gridTheme,scene:observedLst?.meta.scene,
    matches:drawer==='heat'?{type:'FeatureCollection',features:lstScreenResult.matches.map(cell=>lstFeatureById.get(cell.grid_id)).filter(Boolean)}:EMPTY_COLLECTION}),
  [lstCells,lstCollections,populationCells,gridTheme,lstFeatureById,lstScreenResult,observedLst,drawer]);
  useEffect(()=>{
    if(!data||!drawer||evidenceStatus!=='idle')return;
    setEvidenceStatus('loading');
    loadDeferredEvidence(name=>fetch(dataUrl(name))).then(({evidence,errors})=>{
      if(!mountedRef.current)return;
      setSupplementError(errors.supplement);setSourcePreparationError(errors.sourcePreparation);
      setGeometrySourceError(errors.geometrySource);setConditionalError(errors.conditional);
      setData(previous=>previous&&{...previous,...evidence});
      setEvidenceStatus('ready');
    }).catch(error=>{
      if(!mountedRef.current)return;
      [setSupplementError,setSourcePreparationError,setGeometrySourceError,setConditionalError].forEach(set=>set(error.message));
      setEvidenceStatus('ready');
    });
  },[data,drawer,evidenceStatus]);
  const evidenceBusy=loadingFile||evidenceStatus==='loading';

  const counts = siteScene?.counts || {};
  const native = Boolean(siteScene && data?.scene && siteScene.site_id === data.scene.site_id);
  const centerLabel = `${center[0].toFixed(6)}°E, ${center[1].toFixed(6)}°N`;
  const currentName = native ? `工程样例 ${siteScene.site_id}` : siteScene?.site_id || '尚未确认场地';
  const changes = siteScene?.version_alignment?.joined_diagnostics;
  const snapshotLabels = [...new Set((siteLayers.roads?.features || []).map(f=>f.properties?.rr_snapshot_label).filter(Boolean))];
  const preparationEligible = Boolean(preview && native && imports.length === 0
    && siteScene.scenario_id === data.scene.scenario_id
    && JSON.stringify(siteScene.center_lon_lat) === JSON.stringify(data.scene.center_lon_lat)
    && JSON.stringify(siteLayers.core) === JSON.stringify(data.scene.layers.core));
  const adoptedPreparation = preparationRegistrations.at(-1);
  const adoptedPreparationView = adoptedPreparation && preparationViews[adoptedPreparation.registration_id];
  const residenceCandidates = preparationEligible && adoptedPreparationView
    ? adoptedPreparationView.inputs[RESIDENCE_SOURCE_PATH] : EMPTY_COLLECTION;
  const activeSourceRegistration=sourcePreparationRegistrations.find(item=>item.group_id===sourceReviewGroup)
    || data?.currentSourcePreparationRegistrations?.find(item=>item.group_id===sourceReviewGroup);
  const activeSourceView=activeSourceRegistration && (sourcePreparationViews[sourceReviewGroup]?.registration?.registration_id===activeSourceRegistration.registration_id
    ? sourcePreparationViews[sourceReviewGroup] : data?.currentSourcePreparationViews?.[sourceReviewGroup]?.registration?.registration_id===activeSourceRegistration.registration_id ? data.currentSourcePreparationViews[sourceReviewGroup] : null);
  const sourceReviewCollections=useMemo(()=>{
    const value=activeSourceView?.summary;
    if(sourceReviewGroup==='micro-source-overlay' && value) return {...EMPTY_SOURCE_REVIEW,source_cells:sourceDisplay(value.displayCollections.cells,sourceReviewGroup,'cells'),source_partition_roads:sourceDisplay(value.displayCollections.roads,sourceReviewGroup,'roads')};
    if(sourceReviewGroup==='road-source-connectivity' && value) return {...EMPTY_SOURCE_REVIEW,source_nodes:sourceDisplay(value.display_layers.nodes,sourceReviewGroup,'nodes'),source_segments:sourceDisplay(value.display_layers.segments,sourceReviewGroup,'segments'),source_receptors:sourceDisplay(value.display_layers.receptors,sourceReviewGroup,'receptors')};
    return EMPTY_SOURCE_REVIEW;
  },[sourceReviewGroup,activeSourceView]);
  const activeGeometryRegistration=geometrySourceRegistrations.find(item=>item.group_id===geometryReviewGroup) || data?.currentGeometrySourceRegistrations?.find(item=>item.group_id===geometryReviewGroup);
  const activeGeometryView=activeGeometryRegistration && (geometrySourceViews[geometryReviewGroup]?.registration?.registration_id===activeGeometryRegistration.registration_id?geometrySourceViews[geometryReviewGroup]:data?.currentGeometrySourceViews?.[geometryReviewGroup]?.registration?.registration_id===activeGeometryRegistration.registration_id?data.currentGeometrySourceViews[geometryReviewGroup]:null);
  const geometryReviewCollections=useMemo(()=>activeGeometryView?geometryReviewCollectionsFor(activeGeometryView,geometryReviewOptions,geometrySelectedRef):EMPTY_GEOMETRY_REVIEW,[activeGeometryView,geometryReviewOptions,geometrySelectedRef]);
  preparationScopeRef.current = {scene:siteScene,layers:siteLayers,preview,imports,eligible:preparationEligible};
  // Persisted state plus user choices only: loading and notifications must not
  // invalidate the operation that produced them.
  projectStateRef.current = {sourcePackage:data?.sourcePackage,scene:siteScene,layers:siteLayers,
    imports,researchRegistrations,preparationRegistrations,supplementRegistrations,supplementsFieldPresent,sourcePreparationRegistrations,sourcePreparationsFieldPresent,geometrySourceRegistrations,geometrySourcesFieldPresent,conditionalRegistrations,conditionalDrafts,conditionalSourcesPresent,conditionalDraftsPresent,stage,region,center,location,
    visible,offline,preview,drawer,selected,orbit,importRole,declaredCrs};

  function openExample() {
    if(!data) return;
    setSiteScene(deepCopy(data.scene));
    setSiteLayers(layerSubset(data.scene.layers));
    setImports([]);
    setCenter(data.scene.center_lon_lat);
    setLocation(data.scene.site_id);
    setPreview(true);
    setSelected(null);setLastExport(null);
    setSourceReviewGroup('');setSourceSelectedRef(null);
    setGeometryReviewGroup('');setGeometrySelectedRef(null);
    setDirty(true);
    mapRef.current?.flyTo({center:data.scene.center_lon_lat,zoom:14.5,pitch:35,padding:0,duration:window.matchMedia('(prefers-reduced-motion: reduce)').matches?0:1400});
    notify('已定位工程样例，请核对核心、周边与原准备窗。');
  }

  function locateAt(nextCenter,gridFeature=null) {
    // Check before changing any scene, input or registrations. Restored and
    // imported records remain governed by their existing provenance contracts.
    requireStudyLocation(nextCenter,data?.studyBoundary);
    const gridId=gridFeature?.properties?.grid_id;
    if (gridId===data?.scene.site_id) {openExample();return;}
    const scopes=scopesFor(nextCenter);
    if(gridFeature) scopes.core={type:'FeatureCollection',features:[deepCopy(gridFeature)]};
    const nextScene={site_id:gridId || '用户位置预览',scenario_id:`${gridId || nextCenter.map(v=>v.toFixed(6)).join('_')}_geometry_preview`,scenario_type:'geometry_candidate',sample_status:'user_location_preview_not_research_sample',center_lon_lat:nextCenter,scope_registry:[{support_id:'core_100',role:gridId?'candidate_macro_grid':'user_core_preview',width_m:100,status:'display_derivative_not_research_admission'},{support_id:'macro_neighborhood_300',role:gridId?'one_ring_macro_neighborhood':'surrounding_view_preview',width_m:300,status:'display_derivative_not_solver_domain'},{support_id:'physical_solver_domain',role:'solver_domain',width_m:null,status:'not_defined'}],counts:{},tables:{},records:[],version_alignment:{}};
    setPreparationRegistrations([]);
    setSourceReviewGroup('');setSourceSelectedRef(null);
    setGeometryReviewGroup('');setGeometrySelectedRef(null);
    setCenter(nextCenter);
    setSiteLayers(scopes);
    setSiteScene(nextScene);
    setImports([]);
    setLocation(gridId || `${nextCenter[0].toFixed(6)}, ${nextCenter[1].toFixed(6)}`);
    setPreview(true);
    setSelected(null);setLastExport(null);
    setDirty(true);
    notify('位置已预览，此处尚未载入建筑与植被包；可以导入自己的资料。');
  }

  function locate() {
    try {
      const text=location.trim();
      if(!text) throw new Error('请先输入位置、在地图上点选，或选择“浏览真实工程样例”。');
      const node=data.nodes.features.find(f=>f.properties.grid_id===text);
      let cameraCenter;
      if(node) {
        const b=boundsOf({type:'FeatureCollection',features:[node]});
        cameraCenter=[(b[0]+b[2])/2,(b[1]+b[3])/2];
        locateAt(cameraCenter,node);
      } else {
        const values=text.replace(/[，；;]/g,',').split(/[,\s]+/).map(Number);
        if(values.length!==2 || values.some(v=>!Number.isFinite(v)) || Math.abs(values[0])>180 || Math.abs(values[1])>90) throw new Error('请输入已有网格编号，或“经度, 纬度”。地址检索尚未接入。');
        cameraCenter=values;
        locateAt(values);
      }
      mapRef.current?.flyTo({center:cameraCenter,zoom:14.5,pitch:35,padding:0,duration:1000});
    } catch(error) {notify(error.message,true);}
  }

  function locateGrid(gridId) {
    const node=data?.nodes.features.find(feature=>feature.properties?.grid_id===gridId);
    const box=node&&boundsOf({type:'FeatureCollection',features:[node]});
    if(!box){notify('网格不在研究网格中。',true);return;}
    const nextCenter=[(box[0]+box[2])/2,(box[1]+box[3])/2];
    try{
      setStage('region');setOrbit(false);locateAt(nextCenter,node);
      mapRef.current?.flyTo({center:nextCenter,zoom:15.2,pitch:35,padding:0,duration:window.matchMedia('(prefers-reduced-motion: reduce)').matches?0:1000});
    }catch(error){notify(error.message,true);}
  }

  function openHeat() {
    if(drawer==='heat'){changeDrawer('');return;}
    setAgentOpen(false);setOrbit(false);setRegion('成都');
    setVisible(v=>v.observedLst===false?{...v,observedLst:true}:v);
    changeDrawer('heat');
    const map=mapRef.current;
    if(map&&map.getZoom()<11)fitStudy(map);
  }

  function enterSite() {
    if(!preview && stage==='region') {locate();return;}
    const compact=window.matchMedia('(max-width:700px)').matches;
    setStage('site');setDrawer(compact?'':'overview');setOrbit(false);setDirty(true);
    const b=boundsOf(siteLayers.context || siteLayers.macro_context300 || siteLayers.core);
    if(b && mapRef.current) mapRef.current.fitBounds([[b[0],b[1]],[b[2],b[3]]],{padding:compact?{top:175,bottom:165,left:75,right:40}:{top:170,bottom:130,left:100,right:430},pitch:55,bearing:-18,maxZoom:18.4,duration:window.matchMedia('(prefers-reduced-motion: reduce)').matches?0:1800});
  }

  function goRegion(next=region) {
    setStage('region');setRegion(next);setDrawer('');setOrbit(false);setDirty(true);
    const map=mapRef.current;
    if(map) {
      if(next==='四川') fitProvince(map);
      else fitCity(map);
    }
  }

  function fitProvince(map,duration=1400) {
    const b=data?.navigationContext?.province_bounds;
    if(!b)return;
    const compact=window.innerWidth<700;
    map.fitBounds([[b[0],b[1]],[b[2],b[3]]],{padding:compact?{top:240,bottom:310,left:35,right:55}:{top:210,bottom:245,left:70,right:100},
      pitch:20,bearing:-10,maxZoom:6.8,duration:window.matchMedia('(prefers-reduced-motion: reduce)').matches?0:duration});
  }

  function fitStudy(map) {
    const b=data?.navigationContext?.study_bounds;
    if(!b)return;
    const compact=window.innerWidth<700;
    map.fitBounds([[b[0],b[1]],[b[2],b[3]]],{padding:compact?{top:235,bottom:310,left:35,right:55}:{top:220,bottom:245,left:80,right:100},
      pitch:38,bearing:-12,maxZoom:12.8,duration:window.matchMedia('(prefers-reduced-motion: reduce)').matches?0:1400});
  }

  function fitCity(map,duration=1400) {
    const b=data?.cityContext?.chengdu_bounds;
    if(!b)return;
    const compact=window.innerWidth<700;
    map.fitBounds([[b[0],b[1]],[b[2],b[3]]],{padding:compact?{top:220,bottom:300,left:35,right:55}:{top:205,bottom:245,left:70,right:100},
      pitch:25,bearing:-12,maxZoom:10.1,duration:window.matchMedia('(prefers-reduced-motion: reduce)').matches?0:duration});
  }

  function goStudy() {
    setStage('region');setRegion('成都');setDrawer('');setOrbit(false);setDirty(true);
    if(mapRef.current)fitStudy(mapRef.current);
  }

  function project() {
    if(!data || !siteScene) throw new Error('尚未载入场地资料。');
    const map=mapRef.current;
    const camera=map?{center:map.getCenter().toArray(),zoom:map.getZoom(),bearing:map.getBearing(),pitch:map.getPitch()}:null;
    return createProject(data.sourcePackage,siteScene,{stage,region,center,location,visible,offline,camera,preview,drawer:['source-preparations','geometry-sources','conditional-scenarios'].includes(drawer)?'':drawer,selectedReference:selected?{layerKey:selected.layerKey,id:selected.feature.id,platformId:selected.feature.properties?.__platform_object_id}:null},siteLayers,imports,researchRegistrations,preparationRegistrations,supplementsFieldPresent?supplementRegistrations:undefined,sourcePreparationsFieldPresent?sourcePreparationRegistrations:undefined,geometrySourcesFieldPresent?geometrySourceRegistrations:undefined,conditionalSourcesPresent?conditionalRegistrations:undefined,conditionalDraftsPresent?conditionalDrafts:undefined);
  }

  function projectSnapshot() {
    const map=mapRef.current;
    const camera=map?{center:map.getCenter().toArray(),zoom:map.getZoom(),bearing:map.getBearing(),pitch:map.getPitch()}:null;
    return {state:projectStateRef.current,camera:JSON.stringify(camera)};
  }

  function requireUnchangedProject(snapshot) {
    const current=projectSnapshot();
    if(Object.keys(snapshot.state).some(key=>snapshot.state[key]!==current.state[key]) || snapshot.camera!==current.camera) {
      throw new Error('等待期间工程或视图已更新，已保留当前工程，请重试。');
    }
  }

  async function verifiedPreparationViews(registrations = []) {
    const pairs = await Promise.all(registrations.map(async registration =>
      [registration.registration_id,await verifyPreparationRegistration(registration)]));
    return Object.fromEntries(pairs);
  }

  async function adoptPreparationRegistration() {
    const registration = data?.currentPreparationRegistration;
    if (!preparationEligible || !registration || preparationRegistrations.some(item => item.registration_id === registration.registration_id)) return;
    try {
      setLoadingFile(true);
      const scope = preparationScopeRef.current;
      const view = await verifyPreparationRegistration(registration);
      const currentScope = preparationScopeRef.current;
      if (!currentScope.eligible || currentScope.scene !== scope.scene || currentScope.layers !== scope.layers || currentScope.imports !== scope.imports) throw new Error('场地已改变，请在对应试点重新确认。');
      setPreparationRegistrations(items => items.some(item => item.registration_id === registration.registration_id)
        ? items : [...items,deepCopy(registration)]);
      setPreparationViews(views => ({...views,[registration.registration_id]:view}));
      setDirty(true);
      notify('已接纳对应试点的准备资料，原场景和科研登记保留。住宅标签候选可独立显隐；科学分析条件仍待补。');
    } catch (error) { notify(`准备资料未接纳：${error.message}`,true); }
    finally { setLoadingFile(false); }
  }

  async function adoptSupplements(){
    const snapshot=projectSnapshot();
    try{setLoadingFile(true);const current=data.currentSupplementRegistrations;const merged=[...supplementRegistrations,...current.filter(r=>!supplementRegistrations.some(old=>old.registration_id===r.registration_id))];const views=await verifySupplementRegistrations(merged);requireUnchangedProject(snapshot);setSupplementRegistrations(deepCopy(merged));setSupplementViews(views);setSupplementsFieldPresent(true);setDirty(true);notify('五组成果资料已接纳，原场景、两轮科研登记和冻结准备包分别保留。当前开放资料审阅。');}catch(error){notify('成果资料未接纳：'+error.message,true);}finally{setLoadingFile(false);}
  }

  async function adoptSourcePreparations() {
    const current=data?.currentSourcePreparationRegistrations || [];
    if(!current.length) return;
    const snapshot=projectSnapshot();
    try {
      setLoadingFile(true);
      const merged=[...sourcePreparationRegistrations,...current.filter(item=>!sourcePreparationRegistrations.some(old=>old.registration_id===item.registration_id))];
      validateSourcePreparationRegistrations(merged);
      const views=await verifySourcePreparationRegistrations(merged);
      requireUnchangedProject(snapshot);
      setSourcePreparationRegistrations(deepCopy(merged));setSourcePreparationViews(views);setSourcePreparationsFieldPresent(true);setDirty(true);
      notify('三组来源准备已接纳为只读审阅副本，原场景、五组成果、科研登记和冻结准备包分别保留。');
    } catch(error) {notify('来源准备未接纳：'+error.message,true);} finally {setLoadingFile(false);}
  }

  async function adoptGeometrySources() {
    const current=data?.currentGeometrySourceRegistrations || [];
    if(!current.length)return;
    const snapshot=projectSnapshot();
    try {
      setLoadingFile(true);
      const merged=[...geometrySourceRegistrations,...current.filter(item=>!geometrySourceRegistrations.some(old=>old.registration_id===item.registration_id))];
      const views=await geometryViewsForAdoption(merged);
      requireUnchangedProject(snapshot);
      setGeometrySourceRegistrations(retainVerifiedGeometryViews(views));setGeometrySourceViews(views);setGeometrySourcesFieldPresent(true);setDirty(true);
      notify('三组来源几何与对象已接纳为只读审阅副本，原场景、历史登记、五组成果与31件来源准备分别保留。');
    } catch(error) {notify('来源几何未接纳：'+error.message,true);} finally {setLoadingFile(false);}
  }

  function locateGeometry(collection,reference,options=geometryReviewOptions) {
    try {
      const b=boundsOf(collection);if(!b)throw new Error('此完整来源键没有本组显示几何。');
      setGeometryReviewGroup(reference.group_id);setGeometrySelectedRef(reference.kind==='group'?null:reference);setGeometryReviewOptions(options);setDrawer('geometry-sources');setOrbit(false);
      const compact=window.matchMedia('(max-width:700px)').matches;
      mapRef.current?.fitBounds([[b[0],b[1]],[b[2],b[3]]],{padding:compact?{top:160,bottom:170,left:45,right:60}:{top:160,bottom:130,left:110,right:455},maxZoom:19,pitch:25,duration:window.matchMedia('(prefers-reduced-motion: reduce)').matches?0:850});
    } catch(error) {notify('来源几何定位未完成：'+error.message,true);}
  }

  function showGeometryGroup(group) {
    const registration=geometrySourceRegistrations.find(item=>item.group_id===group) || data?.currentGeometrySourceRegistrations?.find(item=>item.group_id===group);
    const view=registration && (geometrySourceViews[group]?.registration?.registration_id===registration.registration_id?geometrySourceViews[group]:data?.currentGeometrySourceViews?.[group]?.registration?.registration_id===registration.registration_id?data.currentGeometrySourceViews[group]:null);
    const target=view&&geometryLocationFor(view,{group_id:group,kind:'group',key:group},geometryReviewOptions);
    if(!target){notify('本组尚未完成原字节与语义核验。',true);return;}
    locateGeometry(target.collection,target.reference,target.options);
  }

  function selectGeometryReference(reference) {
    setGeometrySelectedRef(reference);
    const registration=geometrySourceRegistrations.find(item=>item.group_id===reference.group_id)||data?.currentGeometrySourceRegistrations?.find(item=>item.group_id===reference.group_id);
    const view=registration&&(geometrySourceViews[reference.group_id]?.registration?.registration_id===registration.registration_id?geometrySourceViews[reference.group_id]:data?.currentGeometrySourceViews?.[reference.group_id]);
    const value=view?.selectionLookup?.[reference.kind]?.[reference.key],raw=value?.raw;
    if(reference.group_id==='building_geometry_svf' && (reference.kind==='receptors'||raw?.receptor_key))setGeometryReviewOptions(previous=>({...previous,receptorKey:reference.kind==='receptors'?reference.key:raw.receptor_key,...(raw?.sampling_N?{samplingN:raw.sampling_N}:{}),...(raw?.direction_index_0based!==undefined?{directionIndex:raw.direction_index_0based}:{})}));
  }

  function locateSource(collection,reference) {
    try {
      const b=boundsOf(collection);
      if(!b)throw new Error('此来源记录没有本组显示几何。');
      setSourceReviewGroup(reference.group_id);setSourceSelectedRef(reference.kind==='group'?null:reference);setDrawer('source-preparations');setOrbit(false);
      const compact=window.matchMedia('(max-width:700px)').matches;
      mapRef.current?.fitBounds([[b[0],b[1]],[b[2],b[3]]],{padding:compact?{top:170,bottom:180,left:45,right:60}:{top:160,bottom:130,left:110,right:455},maxZoom:18.5,pitch:30,duration:window.matchMedia('(prefers-reduced-motion: reduce)').matches?0:900});
    } catch(error) {notify('来源定位未完成：'+error.message,true);}
  }

  function showSourceGroup(group) {
    const registration=sourcePreparationRegistrations.find(item=>item.group_id===group) || data?.currentSourcePreparationRegistrations?.find(item=>item.group_id===group);
    const view=registration && (sourcePreparationViews[group]?.registration?.registration_id===registration.registration_id?sourcePreparationViews[group]:data?.currentSourcePreparationViews?.[group]?.registration?.registration_id===registration.registration_id?data.currentSourcePreparationViews[group]:null);
    if(!view) {notify('此来源组尚未完成原字节与语义核验。',true);return;}
    const display=group==='micro-source-overlay'?view.summary.displayCollections.cells:group==='road-source-connectivity'?{type:'FeatureCollection',features:Object.values(view.summary.display_layers).flatMap(layer=>layer.features)}:null;
    setSourceSelectedRef(null);
    if(display)locateSource(display,{group_id:group,kind:'group',key:group});
  }

  function selectMapObject(item) {
    if(item.layerKey.startsWith('geometry_')) {
      const p=item.feature.properties || {};
      if(!GEOMETRY_GROUP_NAMES[p.__geometry_group] || !p.__geometry_kind || !p.__geometry_key){notify('来源几何缺少完整组内身份，已保留当前场地。',true);return;}
      selectGeometryReference({group_id:p.__geometry_group,kind:p.__geometry_kind,key:p.__geometry_key});setDrawer('geometry-sources');return;
    }
    if(item.layerKey.startsWith('source_')) {
      const p=item.feature.properties || {};
      if(!SOURCE_GROUP_NAMES[p.__source_group] || !p.__source_kind || !p.__source_key) {notify('来源显示要素缺少完整组内身份，已保留当前场地。',true);return;}
      setSourceSelectedRef({group_id:p.__source_group,kind:p.__source_kind,key:p.__source_key});setDrawer('source-preparations');
      return;
    }
    setSelected(item);changeDrawer('object');
  }

  function adoptResearchRegistration() {
    const registration = data?.currentResearchRegistration;
    if (!registration) return;
    if (researchRegistrations.some(item => item.registration_id === registration.registration_id)) return;
    setResearchRegistrations(items => [...items,deepCopy(registration)]);
    setDirty(true);
    notify('已追加当前科研登记，原场景、历史来源和先前登记均保留。保存后可随交接包重开。');
  }

  async function restore(value,snapshot=projectSnapshot()) {
    validateProject(value);
    const restoredPreparationViews = await verifiedPreparationViews(value.preparationRegistrations || []);
    const restoredSupplementViews=await verifySupplementRegistrations(value.supplementRegistrations||[]);
    const restoredSourcePreparationViews=await verifySourcePreparationRegistrations(value.sourcePreparationRegistrations||[]);
    const restoredGeometrySourceViews=await verifyGeometrySourceRegistrations(value.geometrySourceRegistrations||[]);
    const restoredConditionalViews=await verifyConditionalSources(value.conditionalSourceRegistrations||[]);
    validateConditionalDrafts(value.conditionalScenarioDrafts||[],value.conditionalSourceRegistrations||[],restoredConditionalViews,[...(value.preparationRegistrations||[]),...(value.sourcePreparationRegistrations||[]),...(value.geometrySourceRegistrations||[])]);
    requireUnchangedProject(snapshot);
    const camera=value.uiState.camera;
    if(camera && mapRef.current){
      const map=mapRef.current,previous={center:map.getCenter().toArray(),zoom:map.getZoom(),bearing:map.getBearing(),pitch:map.getPitch()};
      restoringRef.current=true;
      try{map.jumpTo(camera);}catch(error){try{map.jumpTo(previous);}catch{}throw new Error('相机恢复失败，已保留原工程：'+error.message);}finally{restoringRef.current=false;}
    }
    setSupplementRegistrations(deepCopy(value.supplementRegistrations||[]));setSupplementViews(restoredSupplementViews);setSupplementsFieldPresent(Object.hasOwn(value,'supplementRegistrations'));
    setSourcePreparationRegistrations(deepCopy(value.sourcePreparationRegistrations||[]));setSourcePreparationViews(restoredSourcePreparationViews);setSourcePreparationsFieldPresent(Object.hasOwn(value,'sourcePreparationRegistrations'));
    setGeometrySourceRegistrations(retainVerifiedGeometryViews(restoredGeometrySourceViews));setGeometrySourceViews(restoredGeometrySourceViews);setGeometrySourcesFieldPresent(Object.hasOwn(value,'geometrySourceRegistrations'));
    setConditionalRegistrations(deepCopy(value.conditionalSourceRegistrations||[]));setConditionalViews(restoredConditionalViews);setConditionalSourcesPresent(Object.hasOwn(value,'conditionalSourceRegistrations'));
    setConditionalDrafts(deepCopy(value.conditionalScenarioDrafts||[]));setConditionalDraftsPresent(Object.hasOwn(value,'conditionalScenarioDrafts'));
    setGeometryReviewOptions({samplingN:'2880',directionIndex:'0',windowScope:'inside'});
    setSourceReviewGroup('');setSourceSelectedRef(null);
    setGeometryReviewGroup('');setGeometrySelectedRef(null);
    setLastExport(null);
    setData(prev=>({...prev,sourcePackage:value.sourcePackage}));
    setSiteScene(value.scene);setSiteLayers(value.layers);setImports(value.imports || []);
    setResearchRegistrations(deepCopy(value.researchRegistrations || []));
    setPreparationRegistrations(deepCopy(value.preparationRegistrations || []));
    setPreparationViews(restoredPreparationViews);
    setStage(value.uiState.stage);setRegion(value.uiState.region || '成都');
    setCenter(value.uiState.center);setLocation(value.uiState.location || value.scene.site_id);
    setVisible({...DEFAULT_VISIBLE,...value.uiState.visible});setOffline(!!value.uiState.offline);
    const ref=value.uiState.selectedReference;
    const preparation = value.preparationRegistrations?.at(-1);
    const housing = preparation && restoredPreparationViews[preparation.registration_id]?.inputs[RESIDENCE_SOURCE_PATH];
    const selectedLayer = ref?.layerKey === 'residence_candidates' ? housing : ref && value.layers[ref.layerKey];
    const feature=ref && selectedLayer?.features.find(f=>ref.id!=null?f.id===ref.id:ref.platformId!=null && f.properties?.__platform_object_id===ref.platformId);
    setSelected(feature?{layerKey:ref.layerKey,feature}:null);
    setPreview(!!value.uiState.preview);setDrawer(value.uiState.drawer==='object'&&!feature?'overview':value.uiState.drawer || '');setOrbit(false);setDirty(false);
  }

  async function save() {
    try {
      setLoadingFile(true);
      const snapshot=projectSnapshot();
      const value=project();
      validateProject(value);
      await verifiedPreparationViews(value.preparationRegistrations || []);
      await verifySupplementRegistrations(value.supplementRegistrations||[]);
      await verifySourcePreparationRegistrations(value.sourcePreparationRegistrations||[]);
      await verifyGeometrySourceRegistrations(value.geometrySourceRegistrations||[]);
      const verifiedConditionalViews=await verifyConditionalSources(value.conditionalSourceRegistrations||[]);
      validateConditionalDrafts(value.conditionalScenarioDrafts||[],value.conditionalSourceRegistrations||[],verifiedConditionalViews,[...(value.preparationRegistrations||[]),...(value.sourcePreparationRegistrations||[]),...(value.geometrySourceRegistrations||[])]);
      requireUnchangedProject(snapshot);
      await saveProjectText(JSON.stringify(value),accountId);
      const readback=parseProjectJson(await readSavedProjectText(accountId));
      if(JSON.stringify(readback)!==JSON.stringify(value)) throw new Error('保存读回不一致。');
      requireUnchangedProject(snapshot);
      setSaved(true);setSaveState('已保存');setDirty(false);
      notify(`已保存并读回核对：科研登记 ${researchRegistrations.length} 份，冻结准备 ${preparationRegistrations.length} 份，成果 ${supplementRegistrations.length} 组，来源准备 ${sourcePreparationRegistrations.length} 组，来源几何 ${geometrySourceRegistrations.length} 组。原科学状态保留。`);
    } catch(error) {notify(`保存失败：${error.message}。可改用导出交接包。`,true);}
    finally {setLoadingFile(false);}
  }

  async function restoreSaved() {
    try {
      setLoadingFile(true);
      const snapshot=projectSnapshot();
      const text=await readSavedProjectText(accountId);
      if(!text) throw new Error(accountId?'此账户还没有已保存的场地。':'此浏览器没有已保存的场地。');
      await restore(parseProjectJson(text),snapshot);setSaveState('已保存');notify('已恢复保存的场地、准备资料与视图。');
    } catch(error) {notify(error.message,true);}
    finally {setLoadingFile(false);}
  }

  async function exportProject(format = 'zip') {
    try {
      setLoadingFile(true);
      const snapshot=projectSnapshot();
      const previous=exportSnapshotRef.current;
      const unchanged=previous&&Object.keys(snapshot.state).every(k=>snapshot.state[k]===previous.snapshot.state[k])&&snapshot.camera===previous.snapshot.camera;
      const value=unchanged?previous.value:project();
      await verifiedPreparationViews(value.preparationRegistrations || []);
      await verifySupplementRegistrations(value.supplementRegistrations||[]);
      await verifySourcePreparationRegistrations(value.sourcePreparationRegistrations||[]);
      await verifyGeometrySourceRegistrations(value.geometrySourceRegistrations||[]);
      const verifiedConditionalViews=await verifyConditionalSources(value.conditionalSourceRegistrations||[]);
      validateConditionalDrafts(value.conditionalScenarioDrafts||[],value.conditionalSourceRegistrations||[],verifiedConditionalViews,[...(value.preparationRegistrations||[]),...(value.sourcePreparationRegistrations||[]),...(value.geometrySourceRegistrations||[])]);
      requireUnchangedProject(snapshot);
      exportSnapshotRef.current={snapshot,value};
      const isJson = format === 'json';
      const bytes=isJson ? new TextEncoder().encode(JSON.stringify(value,null,2)) : await makeArchive(value);
      const readback=isJson ? parseProjectJson(new TextDecoder('utf-8',{fatal:true}).decode(bytes)) : await parseArchive(bytes);
      if(JSON.stringify(readback)!==JSON.stringify(value)) throw new Error('导出内容读回不一致。');
      const sha256=await digest(bytes);
      requireUnchangedProject(snapshot);
      const url=URL.createObjectURL(new Blob([bytes],{type:isJson?'application/json':'application/zip'}));
      const link=document.createElement('a');
      link.href=url;link.download=`街区交接_${value.scene.site_id}_${new Date().toISOString().replace(/[:.]/g,'-')}.${isJson?'json':'zip'}`;
      link.click();
      setLastExport({sha256,bytes:bytes.length,filename:link.download,downloadUrl:url});
      notify('交接包已生成并触发下载，内存读回一致。下载后可用“重开交接包”核对磁盘文件。');
    } catch(error) {notify(`导出失败：${error.message}`,true);} finally {setLoadingFile(false);}
  }

  async function reopenFile(event) {
    const file=event.target.files?.[0];event.target.value='';
    if(!file) return;
    try {
      setLoadingFile(true);
      const snapshot=projectSnapshot();
      if(file.size>PROJECT_MAX_FILE_BYTES) throw new Error('文件超过工程96MB读取限额。');
      const bytes=await file.arrayBuffer();
      const value=file.name.toLowerCase().endsWith('.zip')?await parseArchive(bytes):parseProjectJson(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
      const sha256=await digest(bytes);
      await restore(value,snapshot);setSaveState('已重开');notify(`已从文件重开${value.scene.site_id}；来源哈希、空值与四类状态已保留。`);
      setLastExport({filename:file.name,sha256,bytes:file.size,reopened:true});
    } catch(error) {notify(`无法重开：${error.message}`,true);} finally {setLoadingFile(false);}
  }

  async function importGeometry(event) {
    const file=event.target.files?.[0];event.target.value='';
    if(!file) return;
    try {
      setLoadingFile(true);
      const snapshot=projectSnapshot();
      if(!declaredCrs) throw new Error('先确认此文件的坐标是WGS84经纬度；首版不猜测坐标系。');
      if(file.size>20000000) throw new Error('GeoJSON超过首版20MB限额。');
      const bytes=await file.arrayBuffer();
      const collection=validateCollection(JSON.parse(new TextDecoder().decode(bytes)));
      if(!collection.features.length) throw new Error('文件没有可浏览要素。');
      const sha256=await digest(bytes);
      const b=boundsOf(collection);
      const nextCenter=[(b[0]+b[2])/2,(b[1]+b[3])/2];
      const scopes=scopesFor(nextCenter);
      const imported=deepCopy(collection);
      imported.features=imported.features.map((f,i)=>({...f,properties:{...f.properties,__platform_object_id:`import_${sha256.slice(0,10)}_${i}`,__source_file:file.name,__declared_crs:'EPSG:4326',__science_state:'not_assessed'}}));
      const layers={...scopes,[importRole]:imported};
      const caseId=`用户场地_${sha256.slice(0,8)}`;
      const item={file_name:file.name,sha256,bytes:file.size,feature_count:imported.features.length,declared_crs:'EPSG:4326',declared_role:importRole,file_acceptance:{state:'accepted_for_browse',scope:'json_structure_and_coordinate_range_only'},science_validation:{state:'not_assessed'},integration:{state:'local_geometry_browse'},execution:{state:'imported_not_research_run'}};
      requireUnchangedProject(snapshot);
      setSiteScene({site_id:caseId,scenario_id:`${caseId}_geometry`,scenario_type:'geometry_candidate',center_lon_lat:nextCenter,sample_status:'user_provided_geometry_not_verified',scope_registry:[{support_id:'core_100',role:'user_core_preview',width_m:100,status:'platform_derived_preview'},{support_id:'surrounding_view_300',role:'surrounding_view_preview',width_m:300,status:'platform_derived_preview_not_macro_node_admission'},{support_id:'physical_solver_domain',role:'solver_domain',width_m:null,status:'not_defined'}],counts:{imported_feature_count:imported.features.length},tables:{},records:[],version_alignment:{}});
      setSiteLayers(layers);setCenter(nextCenter);setLocation(caseId);setImports([item]);setPreview(true);setStage('region');setModal(false);setLastExport(null);setDirty(true);
      setPreparationRegistrations([]);
      setSourceReviewGroup('');setSourceSelectedRef(null);
    setGeometryReviewGroup('');setGeometrySelectedRef(null);
      mapRef.current?.fitBounds([[b[0],b[1]],[b[2],b[3]]],{padding:150,maxZoom:17,duration:1200});
      notify(`已读取${imported.features.length}个来源要素，可确认范围后进入场地。`);
    } catch(error) {notify(`导入失败：${error.message}`,true);} finally {setLoadingFile(false);}
  }

  const changeDrawer=next=>{setWorkflowOpen(false);setDrawer(next);if(!['source-preparations','geometry-sources'].includes(next) && !['source-preparations','geometry-sources'].includes(drawer))setDirty(true);};
  function workflowAction(action){
    if(action==='project'){
      if(preview)save();
      else{openExample();setStage('site');setDrawer('');}
      return;
    }
    setWorkflowOpen(false);
    if(action==='diagnose'){enterSite();setDrawer('overview');return;}
    setDrawer('');setPlanningWorkspace(action!=='inspection');setAgentOpen(true);setStage('site');
    setAgentNavigation({id:++workflowRequest.current,section:action==='revise'?'edit':action});
  }
  const toggleLayer=key=>{setVisible(v=>({...v,[key]:!(v[key] ?? DEFAULT_VISIBLE[key])}));setDirty(true);};
  async function adoptConditionalSources() {
    try{setLoadingFile(true);const snapshot=projectSnapshot();const next=data.currentConditionalRegistrations;
      if(next.length!==3)throw new Error('三组来源未完整载入。');const views=await verifyConditionalSources(next);requireUnchangedProject(snapshot);
      setConditionalRegistrations(next);setConditionalViews(views);setConditionalSourcesPresent(true);setDirty(true);notify('26件原件已独立接纳；历史、旧来源与科研状态保留。');
    }catch(error){notify(error.message,true);}finally{setLoadingFile(false);}
  }
  function createScenario(mode) {
    try{if(conditionalDrafts.some(d=>d.mode_id===mode))return;if(!conditionalRegistrations.length)throw new Error('请先接纳条件来源。');
      const draft=createConditionalDraft(mode,siteScene.site_id,conditionalViews.conditional_walk_scenario_definition);
      setConditionalDrafts([...conditionalDrafts,draft]);setConditionalDraftsPresent(true);setDirty(true);
    }catch(error){notify(error.message,true);}
  }
  function editScenario(id,changes) {
    try{setConditionalDrafts(items=>items.map(d=>d.draft_id===id?editConditionalDraft(d,changes):d));setConditionalDraftsPresent(true);setDirty(true);}catch(error){notify(error.message,true);}
  }

  const pick=(lonlat,feature)=>{if(stage!=='region')return;try{requireStudyLocation(lonlat,data.studyBoundary);if(preview)return;
    // A temperature cell carries only its grid ID; the scene keeps the original grid feature.
    const gridId=feature?.properties?.grid_id;locateAt(lonlat,gridId?data.nodes.features.find(node=>node.properties?.grid_id===gridId)||null:null);}catch(error){notify(error.message,true);}};

  if(bootError) return <main className="boot"><WarningCircle size={40}/><h1>资料展示包尚未载入</h1><p>{bootError}</p><button onClick={()=>window.location.reload()}>重新载入</button></main>;
  if(!data) return <main className="boot"><Stack size={40}/><h1>正在读取本地研究资料</h1><p>核对来源、范围与场地图层</p></main>;
  const researchEvidence = mode => <ResearchEvidence registrations={researchRegistrations} currentRegistration={data.currentResearchRegistration} error={researchError} mode={mode} onOpen={()=>changeDrawer('research')} onAdopt={adoptResearchRegistration} onExportJson={()=>exportProject('json')}/>;
  const supplementEvidence=mode=><SupplementEvidence registrations={supplementRegistrations} views={supplementViews} currentRegistrations={data.currentSupplementRegistrations||[]} error={supplementError} onAdopt={adoptSupplements} onOpen={()=>changeDrawer('supplements')} onExportJson={()=>exportProject('json')} mode={mode} busy={evidenceBusy}/>;
  const preparationEvidence = mode => <PreparationEvidence registrations={preparationRegistrations} currentRegistration={data.currentPreparationRegistration} currentView={data.currentPreparationView} views={preparationViews} error={preparationError} eligible={preparationEligible} mode={mode} onOpen={()=>changeDrawer('preparation')} onAdopt={adoptPreparationRegistration} onExportJson={()=>exportProject('json')}/>;
  const sourcePreparationEvidence=mode=><SourcePreparationEvidence registrations={sourcePreparationRegistrations} views={sourcePreparationViews} currentRegistrations={data.currentSourcePreparationRegistrations||[]} currentViews={data.currentSourcePreparationViews||{}} error={sourcePreparationError} mode={mode} busy={evidenceBusy} onAdopt={adoptSourcePreparations} onOpen={()=>changeDrawer('source-preparations')} onExportJson={()=>exportProject('json')} onShowGroup={showSourceGroup} onHideMap={()=>{setSourceReviewGroup('');setSourceSelectedRef(null);
    setGeometryReviewGroup('');setGeometrySelectedRef(null);}} onLocate={locateSource} onError={message=>notify(message,true)} reviewGroup={sourceReviewGroup} selectedReference={sourceSelectedRef}/>;

  const geometrySourceEvidence=mode=><GeometrySourceEvidence registrations={geometrySourceRegistrations} views={geometrySourceViews} currentRegistrations={data.currentGeometrySourceRegistrations||[]} currentViews={data.currentGeometrySourceViews||{}} error={geometrySourceError} mode={mode} busy={evidenceBusy} onAdopt={adoptGeometrySources} onOpen={()=>changeDrawer('geometry-sources')} onExportJson={()=>exportProject('json')} onShowGroup={showGeometryGroup} onHideMap={()=>{setGeometryReviewGroup('');setGeometrySelectedRef(null);}} onLocate={locateGeometry} onError={message=>notify(message,true)} onOptions={setGeometryReviewOptions} onSelectReference={selectGeometryReference} reviewGroup={geometryReviewGroup} selectedReference={geometrySelectedRef} options={geometryReviewOptions}/>;

  const pilotComparison=pilotPreview?.details?.comparison;
  return <main className={`workspace ${stage}`}>
    <AgentPanel workspace={planningWorkspace} launcher={false} accountId={accountId} modelRevision={modelRevision} navigation={agentNavigation} onModelSettings={onModelSettings} open={agentOpen} onOpenChange={value=>{setAgentOpen(value);if(value){setPlanningWorkspace(false);setDrawer('');setWorkflowOpen(false);}}} context={{site_id:siteScene?.site_id,scenario_id:siteScene?.scenario_id,selection:{layer:selected?.layerKey || '',id:String(selected?.feature?.properties?.grid_id || selected?.feature?.properties?.merged_id || selected?.feature?.id || '')}}} onLocate={point=>{setOrbit(false);mapRef.current?.flyTo({center:point,zoom:16,pitch:35,duration:1000});}} onPreview={showPilotPreview} onMapEdit={editPilotMap}/>
    <PlanningWorkflow key={`${accountId}:${siteScene?.site_id}:${siteScene?.scenario_id}`} open={workflowOpen} view={workflowView} onViewChange={setWorkflowView} accountId={accountId} scene={siteScene} siteReady={preview}
      onClose={()=>setWorkflowOpen(false)} onAction={workflowAction}/>
    {pilotPreview?.focused&&pilotPreview.siteId===siteScene?.site_id&&pilotPreview.scenarioId===siteScene?.scenario_id&&!agentOpen&&!workflowOpen&&
      <section className={`pilot-map-preview${pilotComparison?' pilot-map-comparison':''}`} aria-label={pilotComparison?'候选地图对比':'地图候选预览'} data-search-id={pilotPreview.details?.search_id} data-candidate-id={pilotPreview.details?.candidate_id}>
        {pilotComparison?<PilotComparisonSummary comparison={pilotComparison}/>:<div><small>地图范围预览</small><strong>{pilotPreview.details?.label||'改造范围与约束'}</strong>
        {pilotPreview.details?.area_m2!=null&&<span>{pilotPreview.details.area_m2}㎡ · 假设费用 {pilotPreview.details.cost_rmb?.toLocaleString('zh-CN')} 元</span>}
        <p>青绿为选中范围，黄色为登记试算区，粉色为保留区，蓝色为优先区。</p></div>}
        {pilotPreview.details?.candidate_id&&<button onClick={()=>{setPlanningWorkspace(true);setAgentNavigation({id:++workflowRequest.current,section:'candidate_chat'});setAgentOpen(true);}}>讨论这个候选</button>}
        <button onClick={()=>{setPlanningWorkspace(true);setAgentNavigation({id:++workflowRequest.current,section:'edit'});setAgentOpen(true);}}>返回候选与评价</button>
        <button aria-label={pilotComparison?'结束候选对比':'结束地图范围预览'} onClick={()=>setPilotPreview(null)}><X size={18}/></button>
      </section>}
    <MapCanvas sceneLayers={siteLayers} regionalNodes={data.nodes} regionalGreenPoints={data.greenPoints} regionalRoads={data.regionalRoads} cityBoundary={data.cityBoundary} cityGreenPoints={data.cityGreenPoints} urbanGreenPoints={data.urbanGreenPoints} cityEffects={data.cityEffects} browseRegion={region} provinceBoundary={data.provinceBoundary} provinceRivers={data.provinceRivers} provincePlaces={data.provincePlaces} studyBoundary={data.studyBoundary} studyReferenceCenter={data.navigationContext?.study_reference_center} residenceCandidates={residenceCandidates} observedLst={observedLstLayers} sourceReviewCollections={sourceReviewCollections} geometryReviewCollections={geometryReviewCollections} onPilotPoint={pilotPointHandler} planningPilotPreview={pilotPreview?.siteId===siteScene?.site_id&&pilotPreview?.scenarioId===siteScene?.scenario_id?pilotPreview?.collection:null} center={center} stage={stage} locationPicking={stage==='region' && region==='成都' && !preview} visible={visible} offline={offline} orbit={orbit} onOrbitPause={()=>setOrbit(false)} onPick={pick} onStudyFocus={goStudy} onSelect={selectMapObject} onReady={map=>{mapRef.current=map;fitCity(map,0);map.on('moveend',()=>{if(!restoringRef.current)setDirty(true);});}} onMapError={error=>notify(error?.message || String(error),true)}/>
    <header className="masthead">
      <button className="brand" onClick={()=>goRegion('成都')} title="回到成都全域地图"><Stack size={34} weight="duotone"/><span>UrbanCool AI<small>城市热环境 · 协同规划工作台</small></span></button>
      <nav className="steps workflow-nav" aria-label="规划工作路径"><button className={agentOpen&&planningWorkspace?'active':''} aria-pressed={agentOpen&&planningWorkspace} aria-disabled={!preview||undefined} data-tip={preview?undefined:NEED_SITE} onClick={()=>{if(preview)workflowAction('goals');}}>方案工作台</button><button className={workflowOpen&&workflowView==='path'?'active':''} aria-pressed={workflowOpen&&workflowView==='path'} onClick={()=>{setWorkflowView('path');setWorkflowOpen(value=>workflowView==='path'?!value:true);setAgentOpen(false);setDrawer('');}}><Stack size={17}/>规划流程</button><button className={stage==='site'&&DATA_DRAWERS.has(drawer)?'active':''} aria-pressed={stage==='site'&&DATA_DRAWERS.has(drawer)} aria-disabled={stage==='region'&&!preview||undefined} data-tip={stage==='region'&&!preview?NEED_SITE:undefined} onClick={()=>{if(stage==='region'){if(preview)enterSite();}else changeDrawer('overview');}}>地图与资料</button><button className={workflowOpen&&workflowView==='results'?'active':''} aria-pressed={workflowOpen&&workflowView==='results'} onClick={()=>{setWorkflowView('results');setWorkflowOpen(true);setAgentOpen(false);setDrawer('');}}>方案与成果</button></nav>
      <div className="header-actions"><details className="mobile-project-menu" onClick={event=>{if(event.target.closest('button'))event.currentTarget.open=false;}}><summary aria-label="更多项目操作">更多</summary><div>
        <label>区域视野<select aria-label="更多区域视野" value={region} onChange={event=>goRegion(event.target.value)}><option>成都</option><option>四川</option></select></label>
        <button type="button" disabled={!saved||loadingFile} onClick={restoreSaved}>恢复已保存工程</button>
        <button type="button" disabled={loadingFile} onClick={()=>reopenRef.current.click()}>打开交接包</button>
        <button type="button" onClick={()=>changeDrawer('conditional-scenarios')}>评价情景</button>
        <button type="button" onClick={()=>changeDrawer('weibo')}>公开热感知线索</button>
      </div></details><select aria-label="区域视野" value={region} onChange={e=>goRegion(e.target.value)}><option>成都</option><option>四川</option></select>
        <div className="file-menu" ref={fileMenuRef}>
          <button type="button" className="header-action" aria-haspopup="menu" aria-expanded={fileMenuOpen} data-tip="保存、恢复或重开场地工程" onClick={()=>setFileMenuOpen(open=>!open)}><FolderOpen size={19}/><span className="action-label">文件</span><CaretDown size={12}/></button>
          {fileMenuOpen&&<div className="file-menu-list" role="menu" aria-label="场地工程文件" onClick={event=>{if(event.target.closest('button'))setFileMenuOpen(false);}}>
            <button type="button" role="menuitem" disabled={loadingFile} onClick={save}><FloppyDisk size={18}/>保存场地</button>
            <button type="button" role="menuitem" disabled={!saved||loadingFile} onClick={restoreSaved}><FolderOpen size={18}/>{accountId?'恢复账户工程':'恢复本地保存'}</button>
            <button type="button" role="menuitem" disabled={loadingFile} onClick={()=>reopenRef.current.click()}><FileArrowUp size={18}/>重开交接包…</button>
          </div>}
        </div>
        <button className={`mobile-save${dirty?' dirty':''}`} title={dirty?'保存场地（有未保存改动）':'保存场地'} aria-label="保存场地" disabled={loadingFile} onClick={save}><FloppyDisk size={21}/></button>
        <button className={`header-action${drawer==='conditional-scenarios'?' on':''}`} aria-label="两种评价情景" data-tip="分别编辑与保存评价情景" onClick={()=>changeDrawer('conditional-scenarios')}><SlidersHorizontal size={19}/><span className="action-label">情景</span></button>
        <button className={`header-action${drawer==='weibo'?' on':''}`} aria-label="热感知抽样" data-tip="查看公开热感知线索" onClick={()=>changeDrawer('weibo')}><ChatCircleDots size={19}/><span className="action-label">热感知</span></button>
        <span className="ai-entry-wrap"><button type="button" className={`ai-entry${agentOpen&&!planningWorkspace?' on':''}`} aria-pressed={agentOpen&&!planningWorkspace} aria-label="AI 规划助手" data-tip="查询资料 · 整理方案" onClick={()=>{if(agentOpen&&!planningWorkspace){setAgentOpen(false);return;}setPlanningWorkspace(false);setDrawer('');setWorkflowOpen(false);setAgentOpen(true);}}><Sparkle size={18} weight="fill"/><span className="action-label">AI 规划助手</span></button></span>
        {accountControl}<span className={`save-status${dirty?' dirty':saveState==='本地首版'?'':' saved'}`} title={dirty?'有未保存改动':saveState}><i aria-hidden="true"/><span className="save-text">{dirty?'有未保存改动':saveState}</span></span></div>
    </header>

    <aside className="map-tools" aria-label="地图控制">
      <div className="zoom-pill" role="group" aria-label="缩放">
        <button {...tip('地图放大')} onClick={()=>mapRef.current?.zoomIn()}><Plus size={19}/></button>
        <button {...tip('地图缩小')} onClick={()=>mapRef.current?.zoomOut()}><Minus size={19}/></button>
      </div>
      <button {...tip('回到北向')} onClick={()=>mapRef.current?.easeTo({bearing:0,duration:600})}><Compass size={21}/></button>
      {orbit&&<button className="on" {...tip('暂停环视')} onClick={()=>setOrbit(false)}><Pause size={20}/></button>}
      <div className="map-options" ref={mapOptionsRef}>
        <button className={mapOptionsOpen?'on':''} aria-label="地图选项" aria-haspopup="menu" aria-expanded={mapOptionsOpen} data-tip="视角、光效、底图与资料审阅" onClick={()=>setMapOptionsOpen(open=>!open)}><GearSix size={21}/></button>
        {mapOptionsOpen&&<div className="map-options-menu" role="menu" aria-label="地图选项">
          <p>视角</p>
          <button type="button" role="menuitem" onClick={()=>{mapRef.current?.easeTo({pitch:mapRef.current.getPitch()>10?0:55,duration:600});setMapOptionsOpen(false);}}><ArrowsOut size={17}/>切换俯视与倾斜</button>
          <button type="button" role="menuitemcheckbox" aria-checked={orbit} onClick={()=>setOrbit(v=>!v)}><Play size={17}/>环视<i aria-hidden="true"/></button>
          <p>显示</p>
          <button type="button" role="menuitemcheckbox" aria-checked={visible.observedLst!==false} onClick={()=>toggleLayer('observedLst')}>{gridTheme==='population'?<UsersThree size={17}/>:<Thermometer size={17}/>}研究区网格专题<small>{gridTheme==='population'?'居住人口 · WorldPop 2022 估算':'地表温度 · 2022-09-28 观测'}</small><i aria-hidden="true"/></button>
          <button type="button" role="menuitemcheckbox" aria-checked={visible.greenFx!==false} onClick={()=>toggleLayer('greenFx')}><Sparkle size={17}/>地图光效<small>随缩放变化</small><i aria-hidden="true"/></button>
          <button type="button" role="menuitemcheckbox" aria-checked={offline} onClick={()=>{setOffline(v=>!v);setDirty(true);}}><MoonStars size={17}/>只用本地图层<i aria-hidden="true"/></button>
          {stage==='region'&&<><p>资料审阅</p>
            <button type="button" role="menuitem" aria-current={drawer==='source-preparations'||undefined} onClick={()=>{changeDrawer('source-preparations');setMapOptionsOpen(false);}}><Info size={17}/>来源准备审阅</button>
            <button type="button" role="menuitem" aria-current={drawer==='geometry-sources'||undefined} onClick={()=>{changeDrawer('geometry-sources');setMapOptionsOpen(false);}}><Buildings size={17}/>来源几何与对象审阅</button></>}
        </div>}
      </div>
    </aside>

    {stage==='region' && <>
      {visible.observedLst!==false && !agentOpen && !workflowOpen && <ObservedLstLegend parsed={observedLst} error={observedLstError} population={population} populationError={populationError} theme={gridTheme} onTheme={setGridTheme} open={drawer==='heat'} onOpen={openHeat}/>}
      <section className={`entry-dock ${preview?'has-preview':''}`} aria-label="场地定位">
        <div className="dock-title"><MapPin size={22} weight="duotone"/><div><h2>{preview?'确认位置与范围':'定位你的研究场地'}</h2><p>{preview?`${currentName} · ${centerLabel}`:'在成都研究区点选，或输入区内坐标 / 网格编号'}</p></div><div className="scope-label">核心 <strong>100 × 100 m</strong> · 周边视图 <strong>300 × 300 m</strong></div></div>
        <div className="dock-controls"><label className="location-field"><MapPin size={20}/><input aria-label="场地位置" value={location} onChange={e=>{setLocation(e.target.value);setPreview(false);setDirty(true);}} onKeyDown={e=>{if(e.key==='Enter')locate();}} placeholder="经纬度或网格编号，例如 E4125_N33891"/></label><button className="secondary" onClick={()=>{setDeclaredCrs(false);setModal(true);}}><FileArrowUp size={20}/>导入场地资料</button><button className="primary" onClick={preview?enterSite:locate}>{preview?'进入场地':'定位并预览'}<ArrowRight size={24}/></button></div>
        <div className="dock-bottom"><span>{preview?(native?'当前原包仍保留500米准备窗；物理求解域待定义':'此位置的建筑/植被按实际导入资料显示'):'可选范围：当前成都二环研究区 · 范围外仅浏览'}</span><span className="dock-links">{!preview&&<><button className="text-button" onClick={goStudy}>前往成都研究区</button><button className="text-button" onClick={openHeat}>地表温度热点</button><button className="text-button" onClick={()=>{setOrbit(false);setCityOverviewOpen(true);}}>城市总览 · 试用</button></>}<button className="text-button" onClick={openExample}>浏览真实工程样例 <ArrowRight size={15}/></button></span></div>
      </section>
    </>}

    {stage==='site' && <>
      <div className="site-top"><div className="site-location"><button onClick={()=>goRegion()}><ArrowLeft size={16}/>区域</button><span><strong>{currentName}</strong><small>{centerLabel} · {native?'可替换准备样例，非正式研究样本':'用户资料 / 位置预览'}</small></span><span className="status-tag">{native?'工作高度待核':'资料待核'}</span></div>
      <div className="layer-rail" role="group" aria-label="场地图层"><span className="layer-rail-label">图层</span>{[['bounds','范围',Stack],['buildings','建筑',Buildings],['vegetation','植被',Leaf],['roads','道路线',MapPin],['receptors','候选点',Compass]].map(([key,label,Icon])=><button key={key} aria-pressed={visible[key]} className={visible[key]?'on':''} onClick={()=>toggleLayer(key)}><Icon size={16}/><span>{label}</span></button>)}{preparationEligible && adoptedPreparationView && <button aria-label="住宅候选" aria-pressed={visible.residenceCandidates} className={visible.residenceCandidates?'on':''} onClick={()=>toggleLayer('residenceCandidates')}><Buildings size={16}/><span>住宅候选</span></button>}<button aria-pressed={visible.regional} onClick={()=>toggleLayer('regional')} className={visible.regional?'on':''}><Stack size={16}/><span>宏观格网</span></button></div></div>
    </>}

    {drawer && <aside className="detail-drawer" aria-label="资料详情"><div className="drawer-heading">{stage==='site'&&(DATA_DRAWERS.has(drawer)||SITE_SUBPAGES.has(drawer))?<DrawerTabs active={drawer} onChange={changeDrawer}/>:<span className="eyebrow">{drawer==='heat'?'研究区观测':'场地资料与证据'}</span>}<button aria-label="关闭资料详情" onClick={()=>changeDrawer('')}><X size={20}/></button></div>
      {evidenceStatus==='loading'&&DEFERRED_EVIDENCE_DRAWERS.has(drawer)&&<p className="evidence-note" role="status">正在载入并核验来源登记（约 8 MB），完成前接纳和审阅按钮暂不可用。</p>}
      {drawer==='conditional-scenarios' && <ConditionalScenarios registrations={conditionalRegistrations} views={conditionalViews} drafts={conditionalDrafts} otherRegistrations={[...preparationRegistrations,...sourcePreparationRegistrations,...geometrySourceRegistrations]} activeMode={conditionalMode} onMode={setConditionalMode} onAdopt={adoptConditionalSources} onCreate={createScenario} onEdit={editScenario} onExport={exportProject} onSave={save} busy={evidenceBusy} error={conditionalError}/> }
      {drawer==='overview' && <><h2>进入场地，核查资料</h2><p className="muted">{native?'现有GIS、来源体块与已有几何描述可浏览。尚未进行物理求解。':'这里只显示当前位置已载入的资料。没有数据的图层保持空缺。'}</p><ObservedLstSiteFact parsed={observedLst} population={population} gridId={siteScene?.site_id}/>
        {native?<><div className="stat-rows"><div><span>来源建筑 / 工作体块</span><strong>{countText(counts.building_source_count)} / {countText(counts.building_part_count)}</strong></div><div><span>核心植被裁片 / 源连通组</span><strong>{countText(counts.vegetation_fragment_count)} / {countText(counts.source_green_group_count)}</strong></div><div><span>源连通身份</span><strong>{(counts.vegetation_source_group_ids || []).join(", ")}</strong></div><div><span>分类投影面积</span><strong>{countText(counts.classified_projection_area_m2)} m²</strong></div><div><span>道路线（每个时期）</span><strong>{Object.values(counts.roads_per_snapshot || {}).map(v=>`${v}条`).join(" / ")}</strong></div></div><p className="evidence-note">3个裁片不等于3处独立绿地；53个来源建筑与54个工作体块分别计数。两期道路不合并称34条独立道路。</p></>:<div className="empty-note"><Info size={22}/><span>{imports.length?`已导入${imports[0].feature_count}个${LAYER_NAMES[imports[0].declared_role] || '资料'}要素`:'尚未载入该位置的建筑、植被或模拟结果。可导入自己的WGS84 GeoJSON资料。'}</span></div>}
        <h3>范围分别登记</h3><div className="scope-rows">{(siteScene.scope_registry || []).map(scope=><div key={scope.support_id}><i className={scope.width_m===100?'core':scope.width_m===300?'macro':'context'}/><span>{scope.width_m===100?'研究核心':scope.width_m===300?(native?'宏观一圈邻域':'周边视图'):scope.width_m===500?'微观取数准备窗':'物理求解域'}</span><strong>{scope.width_m==null?'待定义':`${scope.width_m} m`}</strong></div>)}</div><p className="evidence-note">{native?'300米不裁掉原500米包，也不作为CFD域。场地展示不扩大已验证研究范围。':'100米核心与300米周边均为显示范围预览，物理求解域须单独定义。'}</p>
        {snapshotLabels.length>0 && <label className="select-row">道路线显示时期<select value={visible.roads_snapshot || ''} onChange={e=>{setVisible(v=>({...v,roads_snapshot:e.target.value}));setDirty(true);}}><option value="">两期分别保留</option>{snapshotLabels.map(v=><option key={v}>{v}</option>)}</select></label>}
        <button className="primary full" onClick={()=>changeDrawer('missing')}>查看待补输入 <ArrowRight size={21}/></button>
        {geometrySourceEvidence('summary')}{sourcePreparationEvidence('summary')}{supplementEvidence('summary')}{preparationEvidence('summary')}{researchEvidence('summary')}
      </>}
      {drawer==='missing' && <><h2>把缺项留在交接中</h2><p className="muted">文件可读、来源一致与科学验证分别记录。空值保持空值。</p>{preparationEvidence('summary')}<RecordList rows={tableRows(siteScene,'micro_missing_inputs')} empty="该位置尚未提交参数/缺项表；不以工程样例参数补齐。"/><button className="primary full" onClick={exportProject} disabled={loadingFile}>导出待补交接包 <DownloadSimple size={20}/></button></>}
      {drawer==='versions' && <><h2>来源与冻结版本</h2><p className="muted">{native?'24个原件为本地引用清单；此平台使用受控展示副本。':'下方24项是平台内置工程包的引用清单，不代表该用户位置已有这些研究资料。'}</p>{imports.map(item=><section className="version-change" key={item.sha256}><h3>当前场地导入来源</h3><RecordList rows={[item]} empty=""/></section>)}{changes && <section className="version-change"><WarningCircle size={22}/><h3>联结表版本不同</h3><p>微观准备包保持冻结来源；当前宏观联结表另行保留，未自动重建场景。</p><dl><dt>冻结SHA256</dt><dd>{changes.frozen_sha256}</dd><dt>当前SHA256</dt><dd>{changes.current_sha256}</dd></dl></section>}
        {geometrySourceEvidence('summary')}{sourcePreparationEvidence('summary')}{supplementEvidence('sources')}{preparationEvidence('sources')}{researchEvidence('sources')}
        <h3>原场景来源清单</h3>
        {(data.sourcePackage.platform_adaptation?.source_version_changes || []).map((change,i)=><div className="evidence-note" key={i}>产品接口本轮已更新，旧清单与当前文件哈希分别记录；不升级科研状态。<pre>{JSON.stringify(change,null,2)}</pre></div>)}
        <div className="source-list">{data.sourcePackage.artifacts.map(a=><details key={a.artifact_id}><summary>{a.purpose || a.artifact_id}<small>{a.type} · {countText(a.bytes)} bytes</small></summary><p>{a.source_project_relative_path}</p><dl><dt>源SHA256</dt><dd>{a.sha256}</dd>{['file_acceptance','science_validation','integration','execution'].map(key=><React.Fragment key={key}><dt>{{file_acceptance:'文件验收',science_validation:'科学验证',integration:'软件接入（源声明）',execution:'执行（源声明）'}[key]}</dt><dd>{showValue(a[key]?.state ?? a[key])}</dd></React.Fragment>)}</dl></details>)}</div>
      </>}
      {drawer==='metrics' && <><h2>已有实算与口径</h2><p className="muted">这些是来源几何代理与候选诊断；不是风速、温度或改造效果。</p><h3>建筑连续描述</h3><RecordList rows={tableRows(siteScene,'micro_geometry_metrics')} empty="未载入该场地的实算指标。"/><h3>目标格六口径记录</h3><RecordList rows={Array.isArray(siteScene.records)?siteScene.records:[]} empty="未载入该位置的候选口径记录。"/><p className="evidence-note">全域6,567个唯一网格、58,215条边和39,402条六口径行分别计数。未适用、缺失与未计算不能填0。</p></>}
      {drawer==='object' && selected && <><h2>{LAYER_NAMES[selected.layerKey] || selected.layerKey}</h2><p className="muted">{selected.layerKey==='residence_candidates'?'住宅发布标签候选，完整源面保留；实际入住、建筑人口与服务角色待核。':'原属性与源身份；未知高度、类别和时点保持原说明。'}</p><dl className="object-fields">{Object.entries(selected.feature.properties || {}).map(([key,value])=><React.Fragment key={key}><dt>{key}</dt><dd>{showValue(value)}</dd></React.Fragment>)}</dl></>}
      {drawer==='preparation' && <><h2>共同试点准备资料</h2>{preparationEvidence('full')}</>}
      {drawer==='supplements' && <><h2>五组成果资料</h2>{supplementEvidence('full')}</>}
      {drawer==='source-preparations' && <><h2>三组来源准备</h2>{sourcePreparationEvidence('full')}</>}
      {drawer==='geometry-sources' && <><h2>来源几何与对象</h2>{geometrySourceEvidence('full')}</>}
      {drawer==='weibo' && <><h2>热感知抽样</h2><HeatPerceptionPanel mode="full"/></>}
      {drawer==='heat' && <ObservedLstPanel parsed={observedLst} error={observedLstError} population={population} populationError={populationError} result={lstScreenResult} screen={lstScreen} onScreen={change=>setLstScreen(current=>({...current,...change}))} onReset={()=>setLstScreen({...DEFAULT_LST_SCREEN,minPopulation:''})} onLocate={locateGrid} downloadUrl={dataUrl(OBSERVED_LST_FILE)} populationUrl={dataUrl(POPULATION_FILE)}/>}
      {drawer==='research' && <><h2>科研开发证据</h2>{researchEvidence('full')}</>}
      {drawer==='capabilities' && <><h2>选择下一项研究任务</h2><p className="muted">当前可进行资料检查与已有指标浏览。各科研模块须通过其输入、研究验证及软件验收。</p>{supplementEvidence('summary')}{preparationEvidence('summary')}{researchEvidence('summary')}<HeatPerceptionPanel mode="summary"/><h3>各方向应用条件</h3><div className="capability-list">{data.sourcePackage.capabilities.map(cap=><details key={cap.capability_id}><summary><span>{cap.capability_id} · {cap.question}</span><em>条件待补 / 待接入</em></summary><dl>{Object.entries(cap).filter(([key])=>!['question','capability_id'].includes(key)).map(([key,value])=><React.Fragment key={key}><dt>{key}</dt><dd>{showValue(value)}</dd></React.Fragment>)}</dl></details>)}</div><div className="goal-note"><h3>两种目标分别保存</h3><p>02：最小标准化指标距离D（无量纲）。</p><p>03：达到共同预测目标的最少新增绿色投影面积（m²），协议与独立搜索待确认。</p><p>D候选换算面积不等于面积最优。当前未执行这两种搜索。</p></div><button className="primary full" onClick={save}>保存分析准备记录 <FloppyDisk size={21}/></button></>}
      <div className="drawer-footer"><button className="secondary" disabled={loadingFile} onClick={save}><FloppyDisk size={18}/>保存</button><button className="secondary" onClick={exportProject} disabled={loadingFile}><DownloadSimple size={18}/>{loadingFile?'整理中':'导出交接'}</button></div>
      {lastExport && <p className="export-receipt">{lastExport.reopened?'已重开文件':'最近导出'}：{lastExport.filename}<br/>SHA256：{lastExport.sha256}<br/>{countText(lastExport.bytes)} bytes</p>}
      {lastExport?.downloadUrl && <a className="secondary full prepared-download" href={lastExport.downloadUrl} download={lastExport.filename}>下载已生成文件</a>}
    </aside>}

    <footer className="map-legend" ref={legendRef}><button type="button" className="legend-toggle" aria-expanded={legendOpen} aria-controls="map-legend-items" onClick={()=>setLegendOpen(open=>!open)}><ListBullets size={16}/>图例</button>{legendOpen&&<div className="legend-items" id="map-legend-items" role="region" aria-label="图例"><span><i className="legend-study"/>高亮边界 · 可选研究区</span>{stage==='region' && region==='四川' && <span><i className="legend-place"/>蓝色城市点 · 导航参考</span>}<span><i className="legend-green"/>{visible.greenFx!==false?'全市地图光效':'地图光效已关闭'}</span><span><i className="legend-building"/>建筑来源几何</span>{stage==='site' && preparationEligible && adoptedPreparationView && <span><i className="legend-residence"/>住宅标签候选</span>}<span><i className="legend-core"/>100米核心</span>{siteLayers.context && <span><i className="legend-context"/>500米准备窗</span>}{stage==='site'&&<span>植被 / 分类投影</span>}<span>青蓝源线 · 2021参考</span><p className="legend-hint">拖动移动 · 滚轮缩放 · 右键拖动旋转</p></div>}<div className="legend-notes">{geometryReviewGroup && <span className="legend-source">来源几何：{GEOMETRY_GROUP_NAMES[geometryReviewGroup]} · 角色 / 物理应用未采用</span>}{sourceReviewGroup && <span className="legend-source">来源审阅：{SOURCE_GROUP_NAMES[sourceReviewGroup]} · 原m² / m · 未采用</span>}<span className="legend-info">{offline?'本地图层与区域轮廓':'在线底图仅供导航'} · DEM未接入 · 尚未仿真</span></div></footer>
    {notice && <div className={`toast ${notice.error?'error':''}`} role={notice.error?'alert':'status'}>{notice.error?<WarningCircle size={21}/>:<CheckCircle size={21}/>}<span>{notice.text}</span><button aria-label="关闭提示" onClick={()=>setNotice(null)}><X size={17}/></button></div>}

    {modal && <div className="modal-backdrop"><section className="import-modal" role="dialog" aria-modal="true" aria-labelledby="import-title"><button className="close" aria-label="关闭导入" onClick={()=>setModal(false)}><X size={22}/></button><FileArrowUp size={36} weight="duotone"/><h2 id="import-title">导入你的场地资料</h2><p>首版读取本机GeoJSON。原文件不改写，图层按你声明的角色显示。</p><label>图层角色<select value={importRole} onChange={e=>setImportRole(e.target.value)}><option value="buildings">建筑轮廓（无高度时仅2D）</option><option value="vegetation">植被投影</option><option value="roads">道路线</option><option value="user_import">其他场地几何</option></select></label><label className="checkbox"><input type="checkbox" checked={declaredCrs} onChange={e=>setDeclaredCrs(e.target.checked)}/>我确认文件坐标为WGS84经纬度（EPSG:4326）</label><p className="evidence-note">GeoPackage、GeoTIFF和OBJ目前通过已有受控研究包接入。未知坐标不猜测；导入成功不代表科学验证通过。</p><button className="primary full" disabled={!declaredCrs || loadingFile} onClick={()=>uploadRef.current.click()}>选择GeoJSON文件 <ArrowRight size={22}/></button><button className="text-button" onClick={()=>{setModal(false);reopenRef.current.click();}}>重开本平台的ZIP / JSON交接包</button></section></div>}
    {cityOverviewOpen && <Suspense fallback={<div className="uc-overview-loading" role="status">正在载入城市总览…<button onClick={()=>setCityOverviewOpen(false)}>返回工作台</button></div>}><CityOverview data={data} onClose={()=>setCityOverviewOpen(false)} onOpenExample={()=>{setCityOverviewOpen(false);goRegion('成都');openExample();}} onLocate={feature=>{
      const box=boundsOf({type:'FeatureCollection',features:[feature]});
      if(!box)return;
      const nextCenter=[(box[0]+box[2])/2,(box[1]+box[3])/2];
      try{requireStudyLocation(nextCenter,data.studyBoundary);setCityOverviewOpen(false);goRegion('成都');locateAt(nextCenter,feature);mapRef.current?.flyTo({center:nextCenter,zoom:14.5,pitch:35,padding:0,duration:window.matchMedia('(prefers-reduced-motion: reduce)').matches?0:1000});}catch(error){notify(error.message,true);}
    }}/></Suspense>}
    <input className="hidden-file" ref={uploadRef} type="file" accept=".geojson,.json" onChange={importGeometry} aria-label="选择场地GeoJSON文件"/>
    <input className="hidden-file" ref={reopenRef} type="file" accept=".zip,.json" onChange={reopenFile} aria-label="选择交接包文件"/>
  </main>;
}

function RecordList({rows,empty}) {
  if(!rows.length) return <p className="empty-note">{empty}</p>;
  return <div className="record-list">{rows.map((row,index)=><details key={index}><summary>{row.parameter_name || row.input_name || row.item || row.metric_id || row.metric || row.variant || row['参数'] || row['名称'] || `来源记录 ${index+1}`}</summary><dl>{Object.entries(row).map(([key,value])=><React.Fragment key={key}><dt>{key}</dt><dd>{showValue(value)}</dd></React.Fragment>)}</dl></details>)}</div>;
}
