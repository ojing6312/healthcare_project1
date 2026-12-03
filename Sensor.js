import React, {useEffect, useRef, useState} from 'react';
import {Button, Text, View} from 'react-native';

export function Sensor({signal, visible}) {
  const [stage, setStage] = useState('connect');
  const [message, setMessage] = useState('');
  const capture = useRef(null);
  const baseline = useRef(0);
  const threshold = useRef(null);
  const reader = useRef(null);
  useEffect(() => () => { reader.current?.cancel().catch(() => {}); }, []);

  function sample(value) {
    const now = Date.now();
    signal.current.time = now;
    const batch = capture.current;
    if (batch && now >= batch.start) {
      batch.values.push(value);
      if (batch.values.length >= 20) {
        const values = batch.values.sort((a,b) => a-b);
        capture.current = null;
        if (batch.kind === 'rest') {
          baseline.current = values[16];
          setStage('grip');
          setMessage('주먹을 쥔 채 다음 버튼을 눌러주세요.');
        } else if (values[5] <= baseline.current * 1.2 + 32) {
          threshold.current = null;
          setStage('rest');
          setMessage('두 신호가 비슷해요. 전극 위치를 확인하고 다시 측정하세요.');
        } else {
          const gap = values[5] - baseline.current;
          threshold.current = [baseline.current + gap * 0.25, baseline.current + gap * 0.45];
          setStage('ready');
          setMessage('설정 완료 · 비행을 시작하세요.');
        }
      }
    }
    if (threshold.current) {
      const [off, on] = threshold.current;
      if (value >= on) signal.current.active = true;
      if (value <= off) signal.current.active = false;
    }
  }

  async function connect() {
    if (!navigator.serial) {setMessage('PC용 Edge 또는 Chrome에서 localhost로 열어주세요.'); return;}
    let port, stream;
    setStage('busy');
    try {
      port = await navigator.serial.requestPort();
      await port.open({baudRate:115200});
      stream = port.readable.getReader();
      reader.current = stream;
      setMessage('피코 숫자 수신 대기 중 · main.py 실행을 확인하세요.');
      const decoder = new TextDecoder();
      let pending = '', received = false;
      while (true) {
        const {value, done} = await stream.read();
        if (done) break;
        pending += decoder.decode(value, {stream:true});
        const lines = pending.split('\n');
        pending = lines.pop().slice(-256);
        for (const line of lines) {
          if (!/^\d{1,5}$/.test(line.trim())) continue;
          if (!received) {received = true; setStage('rest'); setMessage('팔에 힘을 빼고 측정하세요.');}
          sample(Number(line.trim()));
        }
      }
      setMessage('피코 연결이 종료됐어요.');
    } catch (error) {setMessage('포트를 확인하세요. VS Code를 닫고 다시 연결하세요. ' + error.message);}
    finally {
      stream?.releaseLock();
      if (port?.readable) await port.close().catch(() => {});
      reader.current = null; threshold.current = null; capture.current = null;
      signal.current = {active:false,time:0}; setStage('connect');
    }
  }
  function calibrate() {
    const rest = stage !== 'grip';
    threshold.current = null; signal.current.active = false;
    capture.current = {kind:rest?'rest':'grip',start:Date.now()+600,values:[]};
    setStage('busy'); setMessage(rest?'팔에 힘을 빼고 잠시 기다려주세요.':'주먹을 쥔 채 잠시 기다려주세요.');
  }
  if (!visible) return null;
  return <View style={{gap:4, marginVertical:4}}>
    <Button disabled={stage==='busy'} title={({connect:'피코 USB 연결',busy:'수신 중…',rest:'힘 뺀 상태 측정',grip:'주먹 쥔 상태 측정',ready:'센서 다시 맞추기'})[stage]}
      onPress={stage==='connect'?connect:calibrate}/>
    {!!message && <Text style={{color:'#264259',textAlign:'center'}}>{message}</Text>}
  </View>;
}
