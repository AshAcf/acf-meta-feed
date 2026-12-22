// Refresh the primary catalog feeds independently of the local browser capture.
// The main feed covers Used, New and Demo stock at Christchurch and Rangiora.
import {mkdtemp,readFile,writeFile,copyFile,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {parseCSV,mappedRecords,matchingHTML} from './mapped-inventory.mjs';

const working = await mkdtemp(join(tmpdir(),'acf-used-refresh-'));
const source = 'https://www.avoncityford.com/vehicles/search';
const mappedMode=process.env.ACF_MAPPED_REFRESH==='1';
const minPrimaryMatchRate=Number(process.env.MIN_PRIMARY_MATCH_RATE || '0.7');
let html,liveSourceFile='';
if(mappedMode){
 const response=await fetch('https://dataapi.autoplay.co.nz/fbookAd.ashx?id=29&yardList=1684,1685,1686,13928,13929,13930&type=6',{signal:AbortSignal.timeout(30000)});
 if(!response.ok)throw new Error(`AutoPlay HTTP ${response.status}`);
 const csv=await response.text();liveSourceFile=join(working,'live-autoplay.csv');await writeFile(liveSourceFile,csv);
 let liveWebsiteHtml='';
 try{
  const websiteResponse=await fetch(source,{headers:{accept:'text/html','user-agent':'AvonCityFordFeedUpdater/1.0 (+https://www.avoncityford.com)'},signal:AbortSignal.timeout(30000)});
  if(websiteResponse.ok)liveWebsiteHtml=await websiteResponse.text();
  else console.warn(`Live website discovery skipped: inventory HTTP ${websiteResponse.status}.`);
 }catch(error){
  console.warn(`Live website discovery skipped: ${error.message}`);
 }
 const previous=[...parseCSV(await readFile('public/acf-meta-feed.csv','utf8')),...parseCSV(await readFile('public/rangiora-meta-feed.csv','utf8')),...parseCSV(await readFile('public/yard-1684-used.csv','utf8')),...parseCSV(await readFile('public/yard-1685-new.csv','utf8')),...parseCSV(await readFile('public/yard-1686-demo.csv','utf8')),...parseCSV(await readFile('public/yard-13928-used.csv','utf8')),...parseCSV(await readFile('public/yard-13929-demo.csv','utf8')),...parseCSV(await readFile('public/yard-13930-new.csv','utf8'))];
 const maps={...JSON.parse(await readFile('public/yard-1684-url-map.json','utf8')),...JSON.parse(await readFile('public/yard-1685-url-map.json','utf8')),...JSON.parse(await readFile('public/yard-1686-url-map.json','utf8')),...JSON.parse(await readFile('public/yard-13928-url-map.json','utf8')),...JSON.parse(await readFile('public/yard-13929-url-map.json','utf8')),...JSON.parse(await readFile('public/yard-13930-url-map.json','utf8')),...JSON.parse(await readFile('public/url-map.json','utf8')),...JSON.parse(await readFile('public/rangiora-url-map.json','utf8'))};
 html=`${matchingHTML(mappedRecords(parseCSV(csv),previous,maps))}\n${liveWebsiteHtml}`;
}else{
 const response=await fetch(source,{headers:{accept:'text/html'},signal:AbortSignal.timeout(30000)});
 if(!response.ok)throw new Error(`Inventory HTTP ${response.status}`);
 html=await response.text();
}
const count=[...html.matchAll(/<article\b[^>]*class=["'][^"']*\bgw-product-card\b/gi)].length;
if(count<40)throw new Error(`Only ${count} inventory cards; previous feeds preserved.`);
const searchFile=join(working,'inventory.html');await writeFile(searchFile,html);
const files=[];
for(const config of [
 {csv:'yard-1684-used.csv',map:'yard-1684-url-map.json',report:'yard-1684-report.json',yards:'1684',env:{STREET_ADDRESS:'162 Main South Road',CITY:'Christchurch'}},
 {csv:'yard-13928-used.csv',map:'yard-13928-url-map.json',report:'yard-13928-report.json',yards:'13928',env:{URL_BRANCH_ID:'1077',STREET_ADDRESS:'336 Flaxton Road',CITY:'Rangiora'}},
 {csv:'acf-meta-feed.csv',map:'url-map.json',report:'feed-report.json',yards:'1684,1685,1686,13928,13929,13930',env:{STREET_ADDRESS:'162 Main South Road',CITY:'Christchurch',LOCATION_YARD_PATTERN:'^Rangiora\\b',LOCATION_CUSTOM_LABEL_1:'RANGIORA',LOCATION_STREET_ADDRESS:'336 Flaxton Road',LOCATION_CITY:'Rangiora'}},
 {csv:'rangiora-meta-feed.csv',map:'rangiora-url-map.json',report:'rangiora-feed-report.json',yards:'13928,13929,13930',env:{URL_BRANCH_ID:'1077',CUSTOM_LABEL_1:'RANGIORA',STREET_ADDRESS:'336 Flaxton Road',CITY:'Rangiora'}}
]){
 const result=spawnSync(process.execPath,['scripts/update-feed.mjs'],{stdio:'inherit',timeout:120000,env:{...process.env,
  AUTOPLAY_FEED_URL:`https://dataapi.autoplay.co.nz/fbookAd.ashx?id=29&yardList=${config.yards}&type=6`,
  ACF_SEARCH_URL:source,ACF_SEARCH_FILE:searchFile,AUTOPLAY_FEED_FILE:config.csv==='acf-meta-feed.csv'?liveSourceFile:'',
  OUTPUT_FILE:join(working,config.csv),MAP_FILE:join(working,config.map),REPORT_FILE:join(working,config.report),
  URL_BRANCH_ID:'',CUSTOM_LABEL_1:'',LOCATION_YARD_PATTERN:'',LOCATION_CUSTOM_LABEL_1:'',LOCATION_STREET_ADDRESS:'',LOCATION_CITY:'',INCLUDE_VEHICLE_IDS_FILE:'',EXCLUDE_VEHICLE_IDS_FILE:'',
  INCLUDE_TITLE_PATTERN:'',INCLUDE_YARD_PATTERN:'',EXCLUDE_YARD_PATTERN:'',MATCH_TITLE_ONLY:'',REQUIRE_SALE_PRICE:'',ALLOW_EMPTY_SOURCE:'',
  MIN_INVENTORY_CARDS:'40',MIN_FEED_MATCH_RATE:String(minPrimaryMatchRate),...config.env
 }});
 if(result.error || result.status!==0)throw new Error(`${config.csv} generation failed; previous feeds preserved. ${result.error?.message || ''}`);
 const report=JSON.parse(await readFile(join(working,config.report),'utf8'));
 if(!report.published_vehicles || report.match_rate<minPrimaryMatchRate)throw new Error('Generated feed failed validation');
 report.url_verification=mappedMode?'Previously verified stock-ID mappings; year/make/model/title rechecked against live AutoPlay':'Live website exact title and odometer';
 report.website_checked_this_run=!mappedMode;
 await writeFile(join(working,config.report),JSON.stringify(report,null,2)+'\n');
 files.push(config.csv,config.map,config.report);
}
// Publish local outputs only once BOTH feeds have passed their safety checks.
await mkdir('public',{recursive:true});
for(const file of files)await copyFile(join(working,file),join('public',file));
console.log(`Refreshed both primary feeds from ${count} ${mappedMode?'live AutoPlay records with verified mappings':'live inventory cards'}.`);
