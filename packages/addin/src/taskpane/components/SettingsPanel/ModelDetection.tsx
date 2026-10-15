import React, { useCallback, useState } from 'react';
import { AlertCircle, RefreshCw, Search } from 'lucide-react';
import { apiClient } from '../../../services/apiClient';
import type { ModelDetectionRequest } from '../../../services/apiClient';

interface ModelDetectionProps {
    provider: 'claude' | 'openai' | 'ollama';
    /** 后端服务地址 */
    serverUrl: string;
    /** 点击检测时实时读取输入框中的接口地址与密钥 */
    getConfig: () => Omit<ModelDetectionRequest, 'provider'>;
    /** 点选检测结果后填入模型名称 */
    onPick: (model: string) => void;
}

type DetectionStatus = 'idle' | 'loading' | 'done' | 'error';

export default function ModelDetection({ provider, serverUrl, getConfig, onPick }: ModelDetectionProps) {
    const [status, setStatus] = useState<DetectionStatus>('idle');
    const [models, setModels] = useState<string[]>([]);
    const [endpoint, setEndpoint] = useState('');
    const [error, setError] = useState<string | null>(null);

    const detect = useCallback(async () => {
        setStatus('loading');
        setError(null);
        try {
            const result = await apiClient.detectModels({ provider, ...getConfig() }, serverUrl);
            setModels(result.models);
            setEndpoint(result.endpoint);
            if (result.models.length === 0) {
                setError('接口未返回任何模型，可在上方手动填写模型名称。');
                setStatus('error');
                return;
            }
            setStatus('done');
        } catch (err) {
            setModels([]);
            setEndpoint('');
            setError(err instanceof Error ? err.message : '检测模型失败。');
            setStatus('error');
        }
    }, [provider, serverUrl, getConfig]);

    return (
        <div className="space-y-1.5 pt-1">
            <button
                type="button"
                id="detect-models"
                onClick={detect}
                disabled={status === 'loading'}
                className="w-full text-xs font-medium text-gray-600 border border-gray-200 bg-white rounded-lg px-3 py-2 flex items-center justify-center gap-1.5 hover:bg-gray-50 disabled:bg-gray-100 disabled:text-gray-400"
            >
                <RefreshCw size={11} className={status === 'loading' ? 'animate-spin' : undefined} />
                {status === 'loading' ? '检测中…' : '检测可用模型'}
            </button>
            {error && (
                <p className="flex items-start gap-1 text-[10px] leading-relaxed text-red-700">
                    <AlertCircle size={10} className="mt-0.5 flex-shrink-0" />{error}
                </p>
            )}
            {models.length > 0 && (
                <div className="space-y-1">
                    <p className="text-[10px] text-gray-500">检测到 {models.length} 个模型，点选即填入上方模型框：</p>
                    <div id="detected-models" className="max-h-40 overflow-y-auto rounded-lg border border-gray-200 bg-white divide-y divide-gray-100">
                        {models.map((model) => (
                            <button
                                key={model}
                                type="button"
                                onClick={() => onPick(model)}
                                className="w-full text-left text-[11px] px-2 py-1.5 truncate hover:bg-primary-50 hover:text-primary-700"
                                title={model}
                            >
                                {model}
                            </button>
                        ))}
                    </div>
                    {endpoint && <p className="text-[10px] text-gray-400">来源：{endpoint}</p>}
                    <p className="text-[10px] leading-relaxed text-gray-400">修改上方地址或密钥后请重新检测。</p>
                </div>
            )}
            <p className="flex items-start gap-1 text-[10px] leading-relaxed text-gray-400">
                <Search size={10} className="mt-0.5 flex-shrink-0" />
                <span>按已填写的接口地址与密钥读取模型列表，只读取列表，不产生生成费用。</span>
            </p>
        </div>
    );
}
