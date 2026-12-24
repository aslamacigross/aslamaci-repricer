// pg-mem cannot parse IS NOT DISTINCT FROM. Keep the same non-null predicate
// on the two 045 fixture checks only. PostgreSQL uses the original files.
const {migrate}=require('../../src/db/migrate')
exports.migrate=(direction,db,options)=>{
 if(options?.compatibility!=='pg-mem')return migrate(direction,db,options)
 return migrate(direction,{async connect(){
 const c=await db.connect()
 return {release:()=>c.release(),query:(sql,...args)=>c.query(sql.replace(/(supplier_code|price_source) IS NOT DISTINCT FROM 'GRATIS'/g,"COALESCE($1,'') = 'GRATIS'"),...args)}
 }},options)
}
