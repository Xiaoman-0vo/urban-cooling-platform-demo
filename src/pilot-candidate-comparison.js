import {pilotBoxGeometry,pilotBoxWithin} from './pilot-map.js';

export const PILOT_COMPARISON_COLORS={
  comparison_first:'#67dfb8',
  comparison_second:'#bda6ff',
  comparison_overlap:'#f2faff',
};

function rectangleArea([left,bottom,right,top]) {
  return Math.max(0,right-left)*Math.max(0,top-bottom);
}

function exclusiveRectangles(bounds,overlap) {
  if(!rectangleArea(overlap))return [bounds];
  const [left,bottom,right,top]=bounds;
  const [overlapLeft,overlapBottom,overlapRight,overlapTop]=overlap;
  return [
    [left,bottom,overlapLeft,top],
    [overlapRight,bottom,right,top],
    [overlapLeft,bottom,overlapRight,overlapBottom],
    [overlapLeft,overlapTop,overlapRight,top],
  ].filter(rectangleArea);
}

function comparisonFeature(bounds,kind) {
  return {type:'Feature',geometry:pilotBoxGeometry(bounds),properties:{pilot_display:kind}};
}

export function pilotCandidateComparison(batch,firstIndex,secondIndex) {
  const first=batch.candidates[firstIndex],second=batch.candidates[secondIndex];
  const areaBounds=batch.scope.area_bounds;
  if(!areaBounds||!first||!second||first.id===second.id||!pilotBoxWithin(first.bounds_utm,areaBounds)||
    !pilotBoxWithin(second.bounds_utm,areaBounds))return null;

  const [firstLeft,firstBottom,firstRight,firstTop]=first.bounds_utm;
  const [secondLeft,secondBottom,secondRight,secondTop]=second.bounds_utm;
  const overlap=[Math.max(firstLeft,secondLeft),Math.max(firstBottom,secondBottom),
    Math.min(firstRight,secondRight),Math.min(firstTop,secondTop)];
  const overlapArea=rectangleArea(overlap);
  const hasPriority=batch.scope.priority.areas.length>0;
  function describe(candidate,index) {
    const area=rectangleArea(candidate.bounds_utm);
    return {number:index+1,area,exclusiveArea:area-overlapArea,cost:candidate.cost_rmb,
      priorityArea:hasPriority?candidate.priority_overlap_m2:null};
  }

  const features=[
    ...exclusiveRectangles(first.bounds_utm,overlap).map(bounds=>comparisonFeature(bounds,'comparison_first')),
    ...exclusiveRectangles(second.bounds_utm,overlap).map(bounds=>comparisonFeature(bounds,'comparison_second')),
  ];
  if(overlapArea)features.push(comparisonFeature(overlap,'comparison_overlap'));
  return {features,summary:{first:describe(first,firstIndex),second:describe(second,secondIndex),overlapArea}};
}
