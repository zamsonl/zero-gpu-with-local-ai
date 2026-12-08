// Authenticated status, log and shutdown requests to the configured Colab relay.
import {RELAY_ORIGIN as SERVICE} from './deployment.mjs';

export function colabCloudConfig(config){
  if(!config?.relay)return null;
  if(config.relay!==SERVICE||config.host!=='colab'||typeof config.key!=='string'||config.key.length<16)throw new Error('Invalid Colab relay session.');
  return config;
}

export async function colabCloudRequest(config,path,{fetcher=fetch,signal}={}){
  const own=colabCloudConfig(config);if(!own)throw new Error('This helper has no Colab relay session.');
  if(!['/v1/status','/v1/server/log','/v1/server/shutdown','/v1/config'].includes(path))throw new Error('Unsupported Colab relay operation.');
  const post=path.endsWith('/shutdown');
  const response=await fetcher(own.relay+path,{
    method:post?'POST':'GET',
    headers:{'x-relay-key':own.key,...(post?{'content-type':'application/json'}:{})},
    body:post?'{}':undefined,
    redirect:'error',
    signal:signal??AbortSignal.timeout(10000),
  });
  let result=null;try{result=await response.json();}catch{}
  if(!response.ok){
    const error=new Error(result?.error?.message||'Colab relay request failed (HTTP '+response.status+').');
    error.status=response.status;
    throw error;
  }
  return result;
}
