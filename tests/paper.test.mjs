import test from 'node:test'
import assert from 'node:assert/strict'
import { journal } from '../worker/journal.js'
import { runPaper, advance } from '../worker/paper.js'
import { isItem, paperProgress, startAt } from '../src/journal.ts'
import { reconcile } from '../src/room.ts'

const t = Date.parse('2026-12-21T14:33:00Z')
const plan = {entry:45429.2,stop:45570,target:44805,leverage:10,budget:5,entryRate:0.05,exitRate:0.05,takerRate:0.05}
const paper = {id:'demo',created:t-60_000,paper:true,paperSince:t+10000,side:'SHORT',period:'1H',plan,memo:'setup'}
const bar = (ms,hi,lo,p) => [t+ms,p,hi,lo,p]
const trade = (ms,p,a=ms) => ({T:t+ms,p:String(p),a})
function room(items=[]) {
  const data = new Map(items.map(i => ['journal/'+i.id,i]))
  let alarm
  const store = {
    get: async k=>structuredClone(data.get(k)),
    put: async (k,v)=>data.set(k,structuredClone(v)),
    delete: async k=>data.delete(k),
    list: async ({prefix})=>structuredClone(new Map([...data].filter(([k])=>k.startsWith(prefix)))),
    setAlarm: async at=>{alarm=at}, getAlarm:async()=>alarm, deleteAlarm:async()=>{alarm=undefined},
    transaction: f=>f(store),
  }
  const call = (action,args={})=>journal(store,{action,...structuredClone(args)},(obj,status=200)=>({...obj,status}),true)
  return {store,call,item:()=>data.get('journal/demo'),alarm:()=>alarm,read:()=>call('journalRead')}
}

test('existing registration migrates once and the alarm alone handles entry, then TP and fees', async()=>{
  const old = {...paper, openedAt:paper.paperSince}
  delete old.paperSince
  const closed = {...old,id:'done',closed:{id:'done',at:t+40000,side:'SHORT',pnl:2}}
  const r = room([old,closed])
  const first = await r.read()
  assert.equal(first.revision,1)
  assert.deepEqual(first.items,[paper,closed])
  assert.ok(r.alarm())
  assert.equal(startAt(r.item()),paper.paperSince)
  assert.equal((await r.read()).revision,1)
  const run = (ms,bars,ticks)=>runPaper(r.store,async (method,args)=>{
    assert.ok(['klines','aggTrades'].includes(method))
    if (method==='klines') return bars
    assert.ok(args.startTime>=paper.paperSince)
    return ticks.filter(v=>v.T>=args.startTime && v.T<=args.endTime)
  },t+ms+2500)
  await run(30000,[bar(0,45600,44700,44900)],[trade(5000,45600),trade(12500,44700)])
  assert.equal(r.item().openedAt,undefined)
  await run(59000,[bar(0,45600,44700,45430)],[trade(32000,45429.2)])
  const filled = r.item()
  assert.equal(filled.openedAt,t+32000)
  assert.equal(filled.closed,undefined)
  await run(95000,[bar(0,45600,44700,45430),bar(60000,45600,44700,45400)],
    [trade(32000,45429.2),trade(62000,44805),trade(63000,45570)])
  const end = r.item()
  assert.equal(end.paperExit,'TP')
  assert.equal(end.closed.at,t+62000)
  assert.equal(end.closed.quantity,0.0268)
  assert.equal(end.closed.pnl.toFixed(2),'15.52')
  assert.equal(end.closed.exitPrice,44805)
  assert.equal(end.closed.openedAt,filled.openedAt)
  assert.ok(isItem(end))
  assert.equal(r.alarm(),undefined)
  await runPaper(r.store,()=>assert.fail('no jobs'))
  assert.equal((await r.read()).revision,3)
  assert.deepEqual((await r.read()).items,[end,closed])
})

test('new paper activates immediately, outage retries from registration, SL before TP in one minute',async()=>{
  const r = room()
  assert.equal((await r.call('journalSave',{revision:0,changes:[paper]})).status,200)
  assert.ok(r.alarm())
  await runPaper(r.store, async()=>{throw Error('feed test')},t+57000)
  assert.ok((await r.read()).paperStatus[0].failed)
  assert.ok(r.alarm())
  await runPaper(r.store,async(method,args)=>{
    if(method==='klines') return [bar(0,45590,44700,44805)]
    assert.equal(args.startTime,paper.paperSince)
    await r.call('journalSave',{revision:1,changes:[{...paper,memo:'edit'}]})
    return [trade(11000,44805),trade(12000,45430),trade(13000,45570),trade(14000,44805)]
  },t+57000)
  assert.equal(r.item().memo,'edit')
  assert.equal(r.item().paperExit,'SL')
  assert.equal(r.item().closed.pnl.toFixed(2),'-4.99')
  assert.equal(r.item().closed.at,t+13000)
  assert.equal((await r.call('journalSave',{revision:1,changes:[paper]})).status,409)
  assert.equal((await r.call('journalSave',{revision:3,changes:[paper]})).status,400)
})

test('long limit, pre-registration, gap through stop and simultaneous note merge',()=>{
  const i = {...paper,side:'LONG',plan:{...plan,stop:44805,target:45570}}
  assert.equal(advance(i,trade(9999,44805)),i)
  assert.equal(advance(i,trade(13000,45570)),i)
  assert.equal(advance(i,trade(13000,44800)).paperExit,'SL')
  const filled = advance(i,trade(13000,45429.2))
  const done = advance(filled,trade(14000,45570))
  assert.equal(done.paperExit,'TP')
  assert.ok(isItem(done))
  const local = [{...i, memo:'changed'}]
  assert.deepEqual(reconcile(paperProgress([i],[done]),paperProgress(local,[done]),[done]),[{...done,memo:'changed'}])
})

test('concurrent deletion stops the watch and never resurrects a trade',async()=>{
  const r = room([paper])
  await r.read()
  await runPaper(r.store, async method=>{
    if(method==='klines') return [bar(0,45580,44800,45430)]
    await r.call('journalDeletePaper',{revision:1,id:paper.id})
    return [trade(13000,45430)]
  },t+50000)
  assert.equal(r.item(),undefined)
  assert.equal(r.alarm(),undefined)
})

test('busy minute continues by aggregate trade id even for equal timestamps',async()=>{
  const r = room([paper])
  await r.read()
  let page = 0
  const read = async(method,args)=>{
    if(method==='klines') return [bar(0,45580,44800,45430)]
    if (page===5) {
      assert.equal(args.fromId,5000)
      return [trade(15000,44805,5000)]
    }
    const id = page++*1000
    return Array.from({length:1000},(_,k)=>trade(15000,45430,id+k))
  }
  await runPaper(r.store,read,t+55000)
  assert.equal(r.item().openedAt,t+15000)
  assert.equal(r.item().closed,undefined)
  await runPaper(r.store,read,t+59000)
  assert.equal(r.item().paperExit,'TP')
})

test('server alarm reads signed fixed market data without a trading key, open browser or Gate request',async()=>{
  const { DrawingRoom } = await import('../worker/index.js')
  const { createHmac } = await import('node:crypto')
  const now = Math.floor((Date.now()-120000)/60000)*60000
  const r = room([{...paper,created:now,paperSince:now+1000}])
  await r.read()
  const paths = []
  const env = {
    PROXY_SECRET:'test'.repeat(12),
    get TRADE_SECRET() { throw Error('trade credential must not be read') },
    CHART_API:{fetch: async (url,{method,headers,body})=>{
      const path = url.replace('http://127.0.0.1:8789','')
      paths.push(path)
      assert.equal(method,'GET')
      assert.equal(body,undefined)
      assert.match(path,/^\/v1\/paper-market\?kind=(klines|aggTrades)&startTime=\d+&endTime=\d+$/)
      const msg = [headers['X-Chart-Time'],headers['X-Chart-Nonce'],'GET',path,''].join('\n')
      assert.equal(headers['X-Chart-Signature'],createHmac('sha256',env.PROXY_SECRET).update(msg).digest('hex'))
      return Response.json(path.includes('klines') ? [[now,45000,45600,44800,44999]]
        : [{T:now+2000,a:1,p:'45430'},{T:now+3000,a:2,p:'44805'}])
    }}
  }
  await new DrawingRoom({storage:r.store},env).alarm()
  assert.equal(paths.length,2)
  assert.equal(r.item().paperExit,'TP')
  assert.equal(r.alarm(),undefined)
})
