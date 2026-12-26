/** Runs in the head before Next/React: old WebViews can render SSR but stop
 * hydrating when the overview calls Array.at. Keep this bootstrap ES5. */
export const legacyBrowserScript = `
(function(){
if(!Array.prototype.at){
Object.defineProperty(Array.prototype,"at",{configurable:true,writable:true,value:function(index){
if(this==null)throw new TypeError("Array.at called on null");
var obj=Object(this),len=Math.min(Math.max(Math.floor(Number(obj.length)||0),0),9007199254740991);
var n=Number(index)||0;n=n<0?Math.ceil(n):Math.floor(n);
var k=n>=0?n:len+n;return k<0||k>=len?undefined:obj[k];
}});
}
if(!Object.hasOwn){
Object.defineProperty(Object,"hasOwn",{configurable:true,writable:true,value:function(obj,key){
return Object.prototype.hasOwnProperty.call(obj,key);
}});
}
})();`;
