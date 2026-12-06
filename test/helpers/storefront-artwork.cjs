'use strict';
const vm=require('node:vm');
module.exports=function loadStorefrontArtwork(context,source){
 context.window.GAERUProductArtwork=require('../../product-art');
 for(const [start,end] of [
  ['function safeProductImage(','async function loadAndRenderBundles('],
  ['function formatDisplayLabel(','function formatPriceRangeHTML(']
 ]){
  const a=source.indexOf(start),b=source.indexOf(end,a);
  if(a<0||b<=a)throw Error('Missing storefront artwork source boundary: '+start);
  vm.runInContext(source.slice(a,b),context);
 }
};
