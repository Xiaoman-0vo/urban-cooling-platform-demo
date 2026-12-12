import React from 'react';
import {PILOT_COMPARISON_COLORS} from './pilot-candidate-comparison.js';

const number=new Intl.NumberFormat('zh-CN',{maximumFractionDigits:2});
const signed=new Intl.NumberFormat('zh-CN',{maximumFractionDigits:2,signDisplay:'exceptZero'});

export default function PilotComparisonSummary({comparison}) {
  const {first,second,overlapArea}=comparison;
  const metrics=[
    {label:'改造面积',unit:'㎡',first:first.area,second:second.area},
    {label:'假设建设费',unit:'元',first:first.cost,second:second.cost},
  ];
  if(first.priorityArea!=null&&second.priorityArea!=null)
    metrics.push({label:'优先区覆盖',unit:'㎡',first:first.priorityArea,second:second.priorityArea});
  const legend=[
    {kind:'comparison_first',label:`候选 ${first.number} 独有`,area:first.exclusiveArea},
    {kind:'comparison_second',label:`候选 ${second.number} 独有`,area:second.exclusiveArea},
    {kind:'comparison_overlap',label:'重叠',area:overlapArea},
  ];
  return <div className="pilot-comparison-summary">
    <strong>候选 {first.number} 与候选 {second.number}</strong>
    <ul className="pilot-comparison-legend" aria-label="地图图例">
      {legend.map(({kind,label,area})=><li key={kind}>
        <i aria-hidden="true" style={{backgroundColor:PILOT_COMPARISON_COLORS[kind]}}/>{label} {number.format(area)}㎡
      </li>)}
    </ul>
    <table aria-label="候选面积、费用与覆盖差额">
      <thead><tr><th scope="col">项目</th><th scope="col">候选 {first.number}</th><th scope="col">候选 {second.number}</th>
        <th scope="col">差额（{second.number}−{first.number}）</th></tr></thead>
      <tbody>{metrics.map(metric=><tr key={metric.label}>
        <th scope="row">{metric.label}</th><td>{number.format(metric.first)} {metric.unit}</td>
        <td>{number.format(metric.second)} {metric.unit}</td>
        <td>{signed.format(metric.second-metric.first)} {metric.unit}</td>
      </tr>)}</tbody>
    </table>
    <p>黄色为登记区，粉色为保留区。{first.priorityArea==null?'未设置优先区。':'蓝色为优先区。'}</p>
  </div>;
}
